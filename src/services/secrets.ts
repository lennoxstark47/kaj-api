import { createHmac, randomBytes } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { config } from '../config.js';

/** A random token for a cookie or link. Only its hash is stored. */
export const newToken = () => randomBytes(32).toString('base64url');

/** Keyed, so a copy of the database alone can't be used to check guesses. */
export const hashToken = (token: string) =>
  createHmac('sha256', config().KAJ_SECRET).update(token).digest('hex');

// Argon2id is this library's default. The cost follows the OWASP recommendation.
const cost = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

export const hashPassword = (password: string) => hash(password, cost);

let decoy: Promise<string> | undefined;

/** Takes as long for an unknown person as for a wrong password, so neither can be told apart. */
export async function checkPassword(password: string, stored: string | undefined) {
  const matches = await verify(stored ?? (await (decoy ??= hashPassword(newToken()))), password);
  return matches && stored !== undefined;
}
