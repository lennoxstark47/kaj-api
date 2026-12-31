import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { config } from '../config.js';

/**
 * For a secret that Kaj must use as it is, so it can't be hashed. It is encrypted with a key made from
 * KAJ_SECRET, which isn't in the database, and tied to its owner: copied into another row, it can't be
 * read. Each purpose has a key of its own.
 */
export function lockFor(purpose: string) {
  const secret = () => Buffer.from(hkdfSync('sha256', config().KAJ_SECRET, '', purpose, 32));
  return {
    lock: (text: string, owner: string) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secret(), iv).setAAD(Buffer.from(owner));
      const locked = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return `v1.${Buffer.concat([iv, cipher.getAuthTag(), locked]).toString('base64url')}`;
    },
    /** Empty when it can't be read, such as after KAJ_SECRET was changed. */
    unlock: (stored: string, owner: string): string | null => {
      try {
        const all = Buffer.from(stored.replace(/^v1\./, ''), 'base64url');
        const open = createDecipheriv('aes-256-gcm', secret(), all.subarray(0, 12), {
          authTagLength: 16,
        })
          .setAAD(Buffer.from(owner))
          .setAuthTag(all.subarray(12, 28));
        return Buffer.concat([open.update(all.subarray(28)), open.final()]).toString('utf8');
      } catch {
        return null;
      }
    },
  };
}
