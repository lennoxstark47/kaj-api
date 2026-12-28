import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import { s3Storage } from './s3.js';

/*
 * Where the bytes of attachments are: a private S3 bucket, or a folder on the server for those who run
 * Kaj without the internet. What belongs to whom is in the database. Names here are only ids, so
 * nothing about a file shows in a bucket or on a disk.
 */

export type Storage = {
  put: (key: string, bytes: Uint8Array) => Promise<void>;
  read: (key: string) => Promise<Uint8Array>;
  /** One that isn't there is fine. */
  remove: (key: string) => Promise<void>;
};

export function diskStorage(folder: string): Storage {
  return {
    async put(key, bytes) {
      const path = join(folder, key);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      // Under another name first, so that half a file is never taken for a whole one.
      const unfinished = `${path}.${randomUUID()}`;
      try {
        await writeFile(unfinished, bytes, { mode: 0o600 });
        await rename(unfinished, path);
      } catch (error) {
        await rm(unfinished, { force: true });
        throw error;
      }
    },
    read: async (key) => new Uint8Array(await readFile(join(folder, key))),
    async remove(key) {
      const path = join(folder, key);
      await rm(path, { force: true });
      // The folder of this file, once it is empty.
      await rmdir(dirname(path)).catch(() => undefined);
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

/** Writes, reads and removes a small file. For the command that checks the settings. */
export async function tryStorage(storage: Storage) {
  const key = `check/${randomUUID()}/1`;
  const bytes = new TextEncoder().encode('Kaj can write here.');
  await storage.put(key, bytes);
  const back = await storage.read(key);
  await storage.remove(key);
  if (Buffer.compare(back, bytes) !== 0) throw new Error('What was read is not what was written.');
}
