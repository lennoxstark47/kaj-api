import { createHash, createHmac } from 'node:crypto';
import type { Storage } from './storage.js';

/*
 * Amazon S3, or a server that speaks the same language. Kaj needs three plain requests, so it signs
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
  const canonical = [
    request.method,
    request.url.pathname,
    '',
    ...names.map((name) => `${name}:${headers[name]!.trim()}`),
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

export function s3Storage(settings: S3Settings): Storage {
  const base = settings.endpoint
    ? `${settings.endpoint}/${settings.bucket}`
    : `https://${settings.bucket}.s3.${settings.region}.amazonaws.com`;

  /** Each of these can be repeated without harm, so a hiccup on the way isn't a failure yet. */
  async function send(method: string, key: string, body?: Uint8Array): Promise<Response> {
    const url = new URL(`${base}/${key}`);
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt === tries;
      try {
        const answer = await fetch(url, {
          method,
          headers: signed(settings, { method, url, ...(body ? { body } : {}) }),
          ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}),
          redirect: 'error',
          signal: AbortSignal.timeout(timeout),
        });
        if (answer.status < 500 || last) return answer;
        await answer.body?.cancel();
      } catch {
        // Its message can name the address. What matters is that nothing answered.
        if (last) throw new S3Error('S3 did not answer');
      }
      await new Promise((done) => setTimeout(done, 200 * attempt));
    }
  }
  const refused = async (answer: Response) => {
    const code = /<Code>(\w+)<\/Code>/.exec(await answer.text().catch(() => ''))?.[1];
    return new S3Error(`S3 answered ${answer.status}${code ? ` ${code}` : ''}`);
  };

  return {
    async put(key, bytes) {
      const answer = await send('PUT', key, bytes);
      if (!answer.ok) throw await refused(answer);
      await answer.body?.cancel();
    },
    async read(key) {
      const answer = await send('GET', key);
      if (!answer.ok) throw await refused(answer);
      return new Uint8Array(await answer.arrayBuffer());
    },
    async remove(key) {
      const answer = await send('DELETE', key);
      // One that is gone already is what was wanted.
      if (!answer.ok && answer.status !== 404) throw await refused(answer);
      await answer.body?.cancel();
    },
  };
}
