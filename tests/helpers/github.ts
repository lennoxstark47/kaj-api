import { createHash, createHmac, randomInt, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import request from 'supertest';
import { app, type World } from './world.js';

export type Asked = {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
};
type Answer = {
  status?: number;
  body?: unknown;
  /** Sent as it is, in place of body. */
  text?: string;
  headers?: Record<string, string>;
};

/** A stand-in for GitHub, at both addresses in the settings. The test decides every answer. */
export async function standInForGithub(answer: (asked: Asked) => Answer) {
  const asked: Asked[] = [];
  const listen = async (address: string) => {
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        const one = { method: req.method!, path: req.url!, headers: req.headers, body };
        asked.push(one);
        const { status = 200, body: says = {}, text, headers = {} } = answer(one);
        res.writeHead(status, {
          'content-type': 'application/json',
          // Or a later stand-in would be sent to a connection that is gone.
          connection: 'close',
          ...headers,
        });
        res.end([204, 304].includes(status) ? undefined : (text ?? JSON.stringify(says)));
      });
    });
    const port = Number(new URL(address).port);
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    server.unref();
    return server;
  };
  const servers = await Promise.all(
    [process.env.GITHUB_API_URL!, process.env.GITHUB_URL!].map(listen),
  );
  return {
    asked,
    stop: async () => {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve) => {
              server.closeAllConnections();
              server.close(() => resolve());
            }),
        ),
      );
    },
  };
}

type Repository = { id: number; full_name: string; private: boolean };
type Installation = {
  login: string;
  type: 'User' | 'Organization';
  suspended_at: string | null;
  repositories: Repository[];
};

/**
 * A small GitHub with accounts, repositories and people who sign in. It checks what GitHub checks:
 * secrets, one use of each code, and that the one who finishes a sign-in is the one who began it.
 */
export async function fakeGithub() {
  const installations = new Map<number, Installation>();
  const codes = new Map<string, { person: number; challenge: string; returnTo: string }>();
  const people = new Map<string, number>();
  const appSecret = `Basic ${Buffer.from(
    `${process.env.GITHUB_CLIENT_ID}:${process.env.GITHUB_CLIENT_SECRET}`,
  ).toString('base64')}`;
  /** Set to answer everything with this. */
  const trouble: { answer: Answer | null } = { answer: null };

  const { asked, stop } = await standInForGithub(({ method, path, headers, body }) => {
    if (trouble.answer) return trouble.answer;
    const url = new URL(path, 'http://github.test');
    const token = headers.authorization?.replace('Bearer ', '') ?? '';
    const asked = `${method} ${url.pathname}`;

    if (asked === 'POST /login/oauth/access_token') {
      const form = new URLSearchParams(body);
      if (form.get('client_secret') !== process.env.GITHUB_CLIENT_SECRET) {
        return { body: { error: 'incorrect_client_credentials' } };
      }
      const code = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const proof = createHash('sha256').update(form.get('code_verifier') ?? '');
      if (
        !code ||
        code.challenge !== proof.digest('base64url') ||
        code.returnTo !== form.get('redirect_uri')
      ) {
        return { body: { error: 'bad_verification_code' } };
      }
      const given = `ghu_${randomUUID()}`;
      people.set(given, code.person);
      return { body: { access_token: given, token_type: 'bearer', scope: '' } };
    }
    if (asked === 'GET /user') {
      const id = people.get(token);
      return id ? { body: { id, login: 'someone' } } : { status: 401 };
    }
    if (method === 'DELETE' && url.pathname.startsWith('/applications/')) {
      if (headers.authorization !== appSecret) return { status: 401 };
      people.delete((JSON.parse(body) as { access_token: string }).access_token);
      return { status: 204 };
    }
    if (asked === 'GET /installation/repositories') {
      const id = Number(/^ghs_(\d+)$/.exec(token)?.[1]);
      const installation = installations.get(id);
      if (!installation || installation.suspended_at) return { status: 403 };
      const size = Number(url.searchParams.get('per_page') ?? 30);
      const start = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
      const all = installation.repositories;
      return { body: { total_count: all.length, repositories: all.slice(start, start + size) } };
    }
    const [, number, rest] =
      /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(url.pathname) ?? [];
    // Everything else needs the app itself.
    if (!number || token.split('.').length !== 3) return { status: 404 };
    const installation = installations.get(Number(number));
    if (!installation) return { status: 404 };
    if (method === 'DELETE') {
      installations.delete(Number(number));
      return { status: 202 };
    }
    if (rest) {
      if (installation.suspended_at) return { status: 403 };
      const expires = new Date(Date.now() + 3_600_000).toISOString();
      return { status: 201, body: { token: `ghs_${number}`, expires_at: expires } };
    }
    return {
      body: {
        id: Number(number),
        account: { login: installation.login, id: 1 },
        target_type: installation.type,
        suspended_at: installation.suspended_at,
        repository_selection: 'selected',
      },
    };
  });

  return {
    asked,
    stop,
    installations,
    people,
    trouble,
    /** Installs the app, and sends the signed message about it, unless told to leave that out. */
    async install(
      person: number,
      { announced = true, ...fields }: Partial<Installation> & { announced?: boolean } = {},
    ) {
      const id = randomInt(10_000_000_000, 90_000_000_000);
      const installation: Installation = {
        login: 'shebok-health',
        type: 'Organization',
        suspended_at: null,
        repositories: [
          { id: id * 10 + 1, full_name: 'shebok-health/web-shop', private: true },
          { id: id * 10 + 2, full_name: 'shebok-health/order-service', private: true },
        ],
        ...fields,
      };
      installations.set(id, installation);
      if (announced) await this.announce(id, person);
      return id;
    },
    announce: (id: number, person: number) =>
      deliver('installation', {
        action: 'created',
        installation: { id, account: { login: installations.get(id)?.login ?? 'x' } },
        sender: { id: person },
      }).expect(202),
    /** Someone opens the address that Kaj gave and signs in. GitHub sends them back with a code. */
    signIn(address: string, person: number) {
      const question = new URL(address).searchParams;
      const code = randomUUID();
      codes.set(code, {
        person,
        challenge: question.get('code_challenge')!,
        returnTo: question.get('redirect_uri')!,
      });
      return { state: question.get('state')!, code };
    },
  };
}
export type FakeGithub = Awaited<ReturnType<typeof fakeGithub>>;

type Github = {
  accounts: { id: string; name: string; paused: boolean; manageUrl: string }[];
  repositories: { id: string; accountId: string; name: string; projects: string[] }[];
};
export const stateIn = (address: string) => new URL(address).searchParams.get('state')!;

/** The first two steps, up to the address where the admin signs in. */
export async function beginConnecting(world: World, installationId: number, admin = world.admin) {
  const start = await admin.post(`${world.base}/github/connect`).expect(200);
  const state = stateIn((start.body as { url: string }).url);
  const next = await admin
    .post(`${world.base}/github/sign-in`, { state, installationId })
    .expect(200);
  return (next.body as { url: string }).url;
}

/** Connects an account, as an admin who installed it. */
export async function connectGithub(
  github: FakeGithub,
  world: World,
  fields?: Parameters<FakeGithub['install']>[1],
) {
  const person = randomInt(1, 1_000_000_000);
  const installation = await github.install(person, fields);
  const answer = github.signIn(await beginConnecting(world, installation), person);
  const { body } = await world.admin.post(`${world.base}/github/confirm`, answer).expect(200);
  return { installation, github: body as Github };
}

let shared: Promise<FakeGithub> | undefined;
/** One for the whole test file, for tests that don't look at what it was asked. */
export const sharedGithub = () => (shared ??= fakeGithub());

export const signatureOf = (body: string | Buffer, secret = process.env.GITHUB_WEBHOOK_SECRET!) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

type Sending = { delivery?: string; signature?: string | null; type?: string; body?: string };

/** Sends a message the way GitHub does. */
export function deliver(event: string, message: object, sending: Sending = {}) {
  const body = sending.body ?? JSON.stringify(message);
  const signature = sending.signature === undefined ? signatureOf(body) : sending.signature;
  const post = request(app)
    .post('/api/webhooks/github')
    .set('content-type', sending.type ?? 'application/json')
    .set('user-agent', 'GitHub-Hookshot/test')
    .set('x-github-event', event)
    .set('x-github-delivery', sending.delivery ?? randomUUID());
  if (signature !== null) post.set('x-hub-signature-256', signature);
  return post.send(body);
}
