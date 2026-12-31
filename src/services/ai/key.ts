import { lockFor } from '../locked.js';

/** A customer's OpenRouter key, tied to its workspace. */
export const { lock, unlock } = lockFor('kaj openrouter key v1');
