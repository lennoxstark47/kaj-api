import { appendFile, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import type { Cdn } from './cdn.js';
import { s3Storage } from './s3.js';

/*
 * Where the bytes of attachments are: a private S3 bucket, or a folder on the server for those who run
 * Kaj without the internet. What belongs to whom is in the database. Names here are only ids, so
 * nothing about a file shows in a bucket or on a disk.
 */

/** What a file is sent with by CloudFront, which asks the storage and not Kaj. */
export type Kept = { type: string; disposition: string };

export type Storage = {
  /** A file that came in one part. */
  put: (key: string, bytes: Uint8Array, kept: Kept) => Promise<void>;
  /** One in several parts. The answer names the upload, and each part has a mark that finish needs. */
  begin: (key: string, kept: Kept) => Promise<string>;
  part: (key: string, upload: string, number: number, bytes: Uint8Array) => Promise<string>;
  finish: (key: string, upload: string, tags: string[]) => Promise<void>;
  /** Fails before it answers when the file isn't there. */
  read: (key: string) => Promise<AsyncIterable<Uint8Array> | Iterable<Uint8Array>>;
  /** One that isn't there is fine. */
  remove: (key: string) => Promise<void>;
};

export function diskStorage(folder: string): Storage {
  /** Under another name first, so that half a file is never taken for a whole one. */
  async function write(path: string, fill: (unfinished: string) => Promise<void>) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const unfinished = `${path}.${randomUUID()}`;
    try {
      await fill(unfinished);
      await rename(unfinished, path);
    } catch (error) {
      await rm(unfinished, { force: true });
      throw error;
    }
  }
  const partsOf = (key: string) => join(folder, `${key}.parts`);
  const mode = 0o600;
  return {
    put: (key, bytes) => write(join(folder, key), (path) => writeFile(path, bytes, { mode })),
    begin: () => Promise.resolve('disk'),
    async part(key, _upload, number, bytes) {
      await write(join(partsOf(key), String(number)), (path) => writeFile(path, bytes, { mode }));
      return String(number);
    },
    async finish(key, _upload, tags) {
      await write(join(folder, key), async (path) => {
        for (const tag of tags) {
          await appendFile(path, await readFile(join(partsOf(key), tag)), { mode });
        }
      });
      await rm(partsOf(key), { recursive: true, force: true });
    },
    async read(key) {
      const file = await open(join(folder, key));
      return file.createReadStream();
    },
    async remove(key) {
      await rm(join(folder, key), { force: true });
      await rm(partsOf(key), { recursive: true, force: true });
    },
  };
}

let chosen: { storage: Storage | null } | undefined;

/** Nothing when neither is set. Attachments are off then, and the rest of Kaj works as always. */
export function fileStorage(): Storage | null {
  if (chosen) return chosen.storage;
  const settings = config();
  const storage = settings.S3_BUCKET
    ? s3Storage({
        bucket: settings.S3_BUCKET,
        region: settings.S3_REGION!,
        keyId: settings.S3_ACCESS_KEY_ID!,
        secret: settings.S3_SECRET_ACCESS_KEY!,
        endpoint: settings.S3_ENDPOINT,
      })
    : settings.ATTACHMENTS_DIR
      ? diskStorage(settings.ATTACHMENTS_DIR)
      : null;
  chosen = { storage };
  return storage;
}

/** For tests. */
export const useStorage = (storage: Storage | null | undefined) => {
  chosen = storage === undefined ? undefined : { storage };
};

export const readAll = async (chunks: Awaited<ReturnType<Storage['read']>>) => {
  const read: Uint8Array[] = [];
  for await (const chunk of chunks) read.push(chunk);
  return Buffer.concat(read);
};

/**
 * Writes, reads and removes a small file. With an address, also opens it there, and makes sure that
 * nobody can without a signature. For the command that checks the settings.
 */
export async function tryStorage(storage: Storage, cdn: Cdn | null = null) {
  const key = `check/${randomUUID()}`;
  const bytes = Buffer.from('Kaj can write here.');
  await storage.put(key, bytes, { type: 'text/plain', disposition: 'attachment' });
  try {
    if (!(await readAll(await storage.read(key))).equals(bytes)) {
      throw new Error('What was read is not what was written.');
    }
    if (!cdn) return;
    const open = (address: string) =>
      fetch(address, { signal: AbortSignal.timeout(20_000) }).catch(() => {
        throw new Error('CloudFront did not answer. Check ATTACHMENTS_CDN_URL and its DNS record.');
      });
    const address = cdn.sign(key);
    // Without a signature first, so that a copy at CloudFront can't hide a mistake.
    if ((await open(address.split('?')[0]!)).ok) {
      throw new Error(
        'CloudFront opens files without a signature. Restrict viewer access in its behaviour now.',
      );
    }
    const answer = await open(address);
    if (!answer.ok || !Buffer.from(await answer.arrayBuffer()).equals(bytes)) {
      throw new Error(`CloudFront answered ${answer.status} to an address that Kaj signed.`);
    }
  } finally {
    await storage.remove(key);
  }
}
