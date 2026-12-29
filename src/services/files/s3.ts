import { createHash, createHmac } from 'node:crypto';
import type { Kept, Storage } from './storage.js';

/*
 * Amazon S3, or a server that speaks the same language. Kaj needs a few plain requests, so it signs
 * them itself instead of bringing in Amazon's library. This is "Signature Version 4":
 * https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
 */

export type S3Settings = {
  bucket: string;
  region: string;
  keyId: string;
  secret: string;
  /** Only for a server that isn't Amazon's. */
  endpoint?: string | undefined;
};

/** Holds the status and Amazon's own code, and nothing about the file. */
export class S3Error extends Error {
  override name = 'S3Error';
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, text: string) =>
  createHmac('sha256', key).update(text).digest();

/** As Amazon wants it, which is a little stricter than encodeURIComponent. */
const encode = (text: string) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** The headers that prove who is asking. Paths are made by Kaj, so nothing in them needs encoding. */
export function signed(
  { region, keyId, secret }: Pick<S3Settings, 'region' | 'keyId' | 'secret'>,
  request: { method: string; url: URL; body?: Uint8Array; headers?: Record<string, string> },
  now = new Date(),
): Record<string, string> {
  const time = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = time.slice(0, 8);
  const bodyHash = sha256(request.body ?? '');
  const headers: Record<string, string> = {
    ...request.headers,
    host: request.url.host,
    'x-amz-content-sha256': bodyHash,
    'x-amz-date': time,
  };
  const names = Object.keys(headers).sort();
  const query = [...request.url.searchParams]
    .map(([name, value]) => `${encode(name)}=${encode(value)}`)
    .sort()
    .join('&');
  const canonical = [
    request.method,
    request.url.pathname,
    query,
    ...names.map((name) => `${name}:${headers[name]!.trim().replace(/ +/g, ' ')}`),
    '',
    names.join(';'),
    bodyHash,
  ].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', time, scope, sha256(canonical)].join('\n');
  const key = [region, 's3', 'aws4_request'].reduce<Buffer>(
    (last, part) => hmac(last, part),
    hmac(`AWS4${secret}`, day),
  );
  const { host: _host, ...sent } = headers;
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${hmac(key, toSign).toString('hex')}`,
  };
}

const tries = 3;
const timeout = 30_000;
type Sent = { query?: Record<string, string>; body?: Uint8Array; headers?: Record<string, string> };

/** What S3 keeps with a file, and CloudFront sends along with it. */
const headersOf = ({ type, disposition }: Kept) => ({
  'content-type': type,
  'content-disposition': disposition,
  // It never changes under its name. Whether someone may open it is decided before, by the signature.
  'cache-control': 'max-age=31536000, immutable',
});

export function s3Storage(settings: S3Settings): Storage {
  const base = settings.endpoint
    ? `${settings.endpoint}/${settings.bucket}`
    : `https://${settings.bucket}.s3.${settings.region}.amazonaws.com`;

  /** Each of these can be repeated without harm, so a hiccup on the way isn't a failure yet. */
  async function send(method: string, key: string, { query, body, headers }: Sent = {}) {
    const url = new URL(`${base}/${key}`);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt === tries;
      // Until it answers. A large file may take longer to arrive than that.
      const patience = new AbortController();
      const timer = setTimeout(() => patience.abort(), timeout);
      try {
        const answer = await fetch(url, {
          method,
          headers: signed(settings, {
            method,
            url,
            ...(body ? { body } : {}),
            ...(headers ? { headers } : {}),
          }),
          ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}),
          redirect: 'error',
          signal: patience.signal,
        });
        if (answer.status < 500 || last) return answer;
        await answer.body?.cancel();
      } catch {
        // Its message can name the address. What matters is that nothing answered.
        if (last) throw new S3Error('S3 did not answer');
      } finally {
        clearTimeout(timer);
      }
      await new Promise((done) => setTimeout(done, 200 * attempt));
    }
  }
  const codeIn = (text: string) => /<Code>(\w+)<\/Code>/.exec(text)?.[1];
  const refused = async (answer: Response) => {
    const code = codeIn(await answer.text().catch(() => ''));
    return new S3Error(`S3 answered ${answer.status}${code ? ` ${code}` : ''}`);
  };

  return {
    async put(key, bytes, kept) {
      const answer = await send('PUT', key, { body: bytes, headers: headersOf(kept) });
      if (!answer.ok) throw await refused(answer);
      await answer.body?.cancel();
    },
    async begin(key, kept) {
      const answer = await send('POST', key, { query: { uploads: '' }, headers: headersOf(kept) });
      if (!answer.ok) throw await refused(answer);
      const id = /<UploadId>([^<]+)<\/UploadId>/.exec(await answer.text())?.[1];
      if (!id) throw new S3Error('S3 began no upload');
      return id;
    },
    async part(key, upload, number, bytes) {
      const query = { partNumber: String(number), uploadId: upload };
      const answer = await send('PUT', key, { query, body: bytes });
      if (!answer.ok) throw await refused(answer);
      await answer.body?.cancel();
      const tag = answer.headers.get('etag');
      if (!tag) throw new S3Error('S3 gave no mark for a part');
      return tag;
    },
    async finish(key, upload, tags) {
      const parts = tags.map(
        (tag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${tag}</ETag></Part>`,
      );
      const body = `<CompleteMultipartUpload>${parts.join('')}</CompleteMultipartUpload>`;
      const answer = await send('POST', key, {
        query: { uploadId: upload },
        body: new TextEncoder().encode(body),
      });
      if (!answer.ok) throw await refused(answer);
      // S3 begins its answer before it is done, so a failure can come with a 200.
      const said = await answer.text();
      if (said.includes('<Error>'))
        throw new S3Error(`S3 answered 200 ${codeIn(said) ?? ''}`.trim());
    },
    async read(key) {
      const answer = await send('GET', key);
      if (!answer.ok) throw await refused(answer);
      return answer.body ?? [];
    },
    async remove(key) {
      const answer = await send('DELETE', key);
      // One that is gone already is what was wanted.
      if (!answer.ok && answer.status !== 404) throw await refused(answer);
      await answer.body?.cancel();
    },
  };
}
