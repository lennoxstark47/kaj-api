import { sign } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../errors.js';
import { WaitUntil } from '../jobs.js';
import { githubSettings, type GithubSettings } from './settings.js';

/** GitHub said no, or something unexpected. It names the kind of request, never an address, a repository or a value. */
export class GithubError extends Error {
  constructor(
    readonly status: number,
    readonly what: string,
    /** Must be safe to log. */
    detail?: string,
  ) {
    super(`GitHub answered ${status} to ${what}${detail === undefined ? '' : `, with ${detail}`}`);
  }
}

/** GitHub could not be reached, or took too long. */
export class GithubAway extends Error {
  constructor(cause: unknown) {
    super('GitHub could not be reached', { cause });
  }
}

/** Takes what Kaj needs from an answer. If it isn't as documented, the error names the first such field. */
export function readAnswer<T>(schema: z.ZodType<T>, answer: unknown, what: string): T {
  const read = schema.safeParse(answer);
  if (read.success) return read.data;
  const field = read.error.issues[0]?.path.join('.') ?? '';
  throw new GithubError(200, what, `something unexpected in "${field}"`);
}

/** For work that a person waits for. GitHub being away is not a mistake of theirs, or of Kaj. */
export async function whileWaiting<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const away =
      error instanceof WaitUntil ||
      error instanceof GithubAway ||
      (error instanceof GithubError && error.status >= 500);
    if (!away) throw error;
    throw new AppError(
      503,
      'github_unavailable',
      "GitHub didn't answer. Try again in a few minutes.",
    );
  }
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

export function requireSettings() {
  const settings = githubSettings();
  if (!settings) throw new Error('GitHub is off');
  return settings;
}

type Sending = {
  /** For errors and logs, such as "list deliveries". */
  what: string;
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
};

/** It never follows a redirect, so a request can't be sent on to another address. */
async function send(url: string, { what, method = 'GET', headers, body }: Sending) {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: { 'user-agent': 'Kaj', ...headers },
      ...(body === undefined ? {} : { body }),
    });
  } catch (error) {
    throw new GithubAway(error);
  }
  if (response.ok) return response;
  await response.body?.cancel();
  const time = waitFor(response);
  if (time) throw new WaitUntil(time);
  throw new GithubError(response.status, what);
}

type Request = {
  what: string;
  /** Starts with a slash. Only ever added to the address in the settings. */
  path: string;
  /** Leave out to ask as the app with its secret, which only a few requests want. */
  token?: string;
  method?: Sending['method'];
  body?: object;
};

/** Asks GitHub's API something. */
export function askGithub({ what, path, token, method = 'GET', body }: Request) {
  const { apiUrl, clientId, clientSecret } = requireSettings();
  const secret = () => Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  return send(`${apiUrl}${path}`, {
    what,
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: token === undefined ? `Basic ${secret()}` : `Bearer ${token}`,
      'x-github-api-version': '2026-03-10',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const tokens = new Map<number, { token: string; until: number }>();
const tokenAnswer = z.object({ token: z.string(), expires_at: z.coerce.date() });

/** Reads for one installation. Its token lasts an hour, and is only ever kept in memory. */
export async function askAsInstallation(
  installation: number,
  request: Omit<Request, 'token' | 'body'>,
) {
  let known = tokens.get(installation);
  if (!known || known.until < Date.now()) {
    const what = 'get access to an installation';
    const response = await askGithub({
      what,
      path: `/app/installations/${installation}/access_tokens`,
      token: appToken(requireSettings()),
      method: 'POST',
    });
    const { token, expires_at } = readAnswer(tokenAnswer, await response.json(), what);
    known = { token, until: +expires_at - 5 * 60_000 };
    tokens.set(installation, known);
  }
  try {
    return await askGithub({ ...request, token: known.token });
  } catch (error) {
    // Taken back early, such as when the app was paused. The next try gets a new one.
    if (error instanceof GithubError && error.status === 401) tokens.delete(installation);
    throw error;
  }
}
export const forgetToken = (installation: number) => tokens.delete(installation);

const signInAnswer = z.union([
  z.object({ access_token: z.string() }),
  z.object({ error: z.string() }),
]);

/**
 * Who signed in at GitHub, from the code it gave them. Empty when the code is wrong or was used.
 * Their token is used for this one question, and then given back.
 */
export async function whoSignedIn(code: string, verifier: string, returnTo: string) {
  const { url, clientId, clientSecret } = requireSettings();
  const what = 'finish a sign-in';
  const response = await send(`${url}/login/oauth/access_token`, {
    what,
    method: 'POST',
    headers: { accept: 'application/json' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: returnTo,
      code_verifier: verifier,
    }),
  });
  const answer = readAnswer(signInAnswer, await response.json(), what);
  if ('error' in answer) {
    if (answer.error === 'bad_verification_code') return null;
    // The others mean that a setting is wrong, so the log must say which.
    throw new GithubError(
      200,
      what,
      /^[a-z_]{1,60}$/.test(answer.error) ? answer.error : 'an error',
    );
  }
  const token = answer.access_token;
  try {
    const person = await askGithub({ what: 'say who signed in', path: '/user', token });
    return readAnswer(z.object({ id: z.number().int() }), await person.json(), 'say who signed in')
      .id;
  } finally {
    // It would expire by itself after 8 hours, so this failing is no reason to stop.
    await askGithub({
      what: 'end a sign-in',
      path: `/applications/${encodeURIComponent(clientId)}/token`,
      method: 'DELETE',
      body: { access_token: token },
    }).catch(() => undefined);
  }
}
