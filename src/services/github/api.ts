import { sign } from 'node:crypto';
import type { z } from 'zod';
import { WaitUntil } from '../jobs.js';
import { githubSettings, type GithubSettings } from './settings.js';

/** GitHub said no, or something unexpected. It names the kind of request, never an address, a repository or a value. */
export class GithubError extends Error {
  constructor(
    readonly status: number,
    readonly what: string,
    unexpectedField?: string,
  ) {
    super(
      `GitHub answered ${status} to ${what}` +
        (unexpectedField === undefined
          ? ''
          : `, with something unexpected in "${unexpectedField}"`),
    );
  }
}

/** Takes what Kaj needs from an answer. If it isn't as documented, the error names the first such field. */
export function readAnswer<T>(schema: z.ZodType<T>, answer: unknown, what: string): T {
  const read = schema.safeParse(answer);
  if (read.success) return read.data;
  throw new GithubError(200, what, read.error.issues[0]?.path.join('.') ?? '');
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Signs in as the app itself, for at most 10 minutes. The app's number also works on Enterprise Server. */
export function appToken({ appId, privateKey }: GithubSettings, now = Date.now()) {
  const seconds = Math.floor(now / 1000);
  // A minute back, in case the two clocks differ.
  const claims = { iat: seconds - 60, exp: seconds + 540, iss: appId };
  const text = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}`;
  return `${text}.${sign('RSA-SHA256', Buffer.from(text), privateKey).toString('base64url')}`;
}

/** When to try again, if GitHub said to wait. */
function waitFor(response: Response): Date | null {
  if (response.status !== 403 && response.status !== 429) return null;
  const header = (name: string) => {
    const value = response.headers.get(name);
    return value === null || value === '' ? NaN : Number(value);
  };
  const seconds = header('retry-after');
  if (seconds >= 0) return new Date(Date.now() + (seconds + 1) * 1000);
  if (header('x-ratelimit-remaining') === 0 && header('x-ratelimit-reset') > 0) {
    return new Date(Math.max(Date.now(), header('x-ratelimit-reset') * 1000) + 1000);
  }
  // Too many at once, without saying how long. GitHub asks for at least a minute.
  return response.status === 429 ? new Date(Date.now() + 60_000) : null;
}

type Request = {
  /** For errors and logs, such as "list deliveries". */
  what: string;
  /** Starts with a slash. Only ever added to the address in the settings. */
  path: string;
  token: string;
  method?: 'GET' | 'POST' | 'DELETE';
};

/** Asks GitHub something. It never follows a redirect, so it can't be sent to another address. */
export async function askGithub({ what, path, token, method = 'GET' }: Request) {
  const settings = githubSettings();
  if (!settings) throw new Error('GitHub is off');
  const response = await fetch(`${settings.apiUrl}${path}`, {
    method,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'user-agent': 'Kaj',
      'x-github-api-version': '2026-03-10',
    },
  });
  if (response.ok) return response;
  await response.body?.cancel();
  const time = waitFor(response);
  if (time) throw new WaitUntil(time);
  throw new GithubError(response.status, what);
}
