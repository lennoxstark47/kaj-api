import { sign, type KeyObject } from 'node:crypto';
import { config } from '../../config.js';

/*
 * CloudFront stands near the people who open files, and has a copy of what was opened there before. It
 * only opens an address that Kaj signed, and Kaj only signs for someone who may see the file:
 * https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-creating-signed-url-canned-policy.html
 */

export type CdnSettings = { url: string; keyId: string; key: KeyObject };
export type Cdn = { sign: (key: string, now?: Date) => string };

/**
 * An address stays the same for this long, so that the browser finds a picture it has already. It works
 * for this long at least, and twice as long at most.
 */
const seconds = 10 * 60;

export function cloudfront({ url, keyId, key }: CdnSettings): Cdn {
  return {
    sign(name, now = new Date()) {
      const address = `${url}/${name}`;
      const expires = (Math.floor(now.getTime() / 1000 / seconds) + 2) * seconds;
      const policy = JSON.stringify({
        Statement: [
          { Resource: address, Condition: { DateLessThan: { 'AWS:EpochTime': expires } } },
        ],
      });
      const signature = sign('sha256', Buffer.from(policy), key)
        .toString('base64')
        .replace(/[+=/]/g, (letter) => ({ '+': '-', '=': '_', '/': '~' })[letter]!);
      return `${address}?Expires=${expires}&Signature=${signature}&Key-Pair-Id=${keyId}&Hash-Algorithm=SHA256`;
    },
  };
}

let chosen: { cdn: Cdn | null } | undefined;

/** Nothing when it isn't set. Files then go through Kaj's server. */
export function fileCdn(): Cdn | null {
  if (chosen) return chosen.cdn;
  const { ATTACHMENTS_CDN_URL: url, ATTACHMENTS_CDN_KEY_ID: keyId } = config();
  const key = config().ATTACHMENTS_CDN_PRIVATE_KEY;
  chosen = { cdn: url && keyId && key ? cloudfront({ url, keyId, key }) : null };
  return chosen.cdn;
}

/** For tests. */
export const useCdn = (cdn: Cdn | null | undefined) => {
  chosen = cdn === undefined ? undefined : { cdn };
};
