import { createHash, createHmac, randomInt, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import request from 'supertest';
import { jobKinds } from '../../src/services/job-kinds.js';
import { app, asOwner, type World } from './world.js';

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
export async function standInForGithub(answer: (asked: Asked) => Answer | Promise<Answer>) {
  const asked: Asked[] = [];
  const listen = async (address: string) => {
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      const reply = async () => {
        const body = Buffer.concat(chunks).toString();
        const one = { method: req.method!, path: req.url!, headers: req.headers, body };
        asked.push(one);
        const { status = 200, body: says = {}, text, headers = {} } = await answer(one);
        res.writeHead(status, {
          'content-type': 'application/json',
          // Or a later stand-in would be sent to a connection that is gone.
          connection: 'close',
          ...headers,
        });
        res.end([204, 304].includes(status) ? undefined : (text ?? JSON.stringify(says)));
      };
      req.on('end', () => void reply());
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

export type Repository = { id: number; full_name: string; private: boolean };
type Run = { status: string; conclusion: string | null };
type FakeCommit = { sha: string; message: string; login?: string | undefined };
/** A pull request on the stand-in. Tests change it, and then send a message or run the jobs. */
export type FakePull = {
  number: number;
  title: string;
  body: string | null;
  branch: string;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  fork: 'no' | 'yes' | 'deleted';
  commits: FakeCommit[];
  reviews: { login: string; state: string }[];
  reviewers: string[];
  updated: Date;
};
export const newCommit = (message = 'Change something', login?: string): FakeCommit => ({
  sha: createHash('sha1').update(randomUUID()).digest('hex'),
  message,
  login,
});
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
  /** Set to answer everything with this, or to hold back answers to some addresses. */
  const trouble: {
    answer: Answer | null;
    hold: { paths: RegExp; until: Promise<unknown> } | null;
  } = { answer: null, hold: null };
  const pulls = new Map<number, FakePull[]>();
  const runs = new Map<string, Run[]>();
  /** Old names of repositories. */
  const renamed = new Map<number, string>();

  const page = (url: URL, all: unknown[]) => {
    const size = Number(url.searchParams.get('per_page') ?? 30);
    const start = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
    return all.slice(start, start + size);
  };
  /** Pull requests, for an installation that may read the repository. */
  const aboutRepository = (url: URL, token: string): Answer => {
    const installation = installations.get(Number(/^ghs_(\d+)$/.exec(token)?.[1]));
    const [, name, rest] = /^\/repos\/([^/]+\/[^/]+)(\/.+)$/.exec(url.pathname)!;
    if (!installation) return { status: 401 };
    if (installation.suspended_at) return { status: 403 };
    const repository = installation.repositories.find((one) => one.full_name === name);
    const now = installation.repositories.find((one) => renamed.get(one.id) === name);
    if (!repository && now) {
      const to = `${process.env.GITHUB_API_URL}/repositories/${now.id}${rest}`;
      return { status: 301, headers: { location: to }, body: { message: 'Moved Permanently' } };
    }
    if (!repository) return { status: 404 };
    const all = pulls.get(repository.id) ?? [];
    const [, sha] = /^\/commits\/(\w+)\/check-runs$/.exec(rest!) ?? [];
    if (sha) {
      const found = runs.get(sha) ?? [];
      return { body: { total_count: found.length, check_runs: page(url, found) } };
    }
    const describe = (pull: FakePull) => ({
      number: pull.number,
      title: pull.title,
      body: pull.body,
      state: pull.state,
      draft: pull.draft,
      user: { login: 'priya-sen' },
      head: {
        ref: pull.branch,
        sha: pull.commits.at(-1)!.sha,
        repo: pull.fork === 'deleted' ? null : { id: pull.fork === 'yes' ? 5 : repository.id },
      },
      base: { ref: 'main', repo: { id: repository.id } },
      requested_reviewers: pull.reviewers.map((login) => ({ login })),
      requested_teams: [],
      created_at: '2026-12-20T10:00:00Z',
      updated_at: pull.updated.toISOString(),
      closed_at: pull.state === 'closed' ? pull.updated.toISOString() : null,
      merged_at: pull.merged ? pull.updated.toISOString() : null,
    });
    if (rest === '/pulls') {
      return { body: page(url, all.filter((pull) => pull.state === 'open').map(describe)) };
    }
    const [, number, what] = /^\/pulls\/(\d+)(\/commits|\/reviews)?$/.exec(rest!) ?? [];
    const pull = all.find((one) => one.number === Number(number));
    if (!pull) return { status: 404 };
    if (what === '/reviews') {
      const said = pull.reviews.map(({ login, state }) => ({ user: { login }, state }));
      return { body: page(url, said) };
    }
    if (what === '/commits') {
      const signed = {
        name: 'Priya Sen',
        email: 'priya@private.example',
        date: '2026-12-21T10:00:00Z',
      };
      const shown = pull.commits.slice(0, 250).map(({ sha, message, login }) => ({
        sha,
        commit: { message, author: signed, committer: signed },
        author: login ? { login } : {},
      }));
      return { body: page(url, shown) };
    }
    return { body: { ...describe(pull), commits: pull.commits.length } };
  };

  const { asked, stop } = await standInForGithub(async ({ method, path, headers, body }) => {
    const answer = trouble.answer;
    if (answer) return answer;
    const url = new URL(path, 'http://github.test');
    const token = headers.authorization?.replace('Bearer ', '') ?? '';
    const asked = `${method} ${url.pathname}`;

    if (method === 'GET' && url.pathname.startsWith('/repos/')) {
      // Made before it is held back, so it says how things were when it was asked.
      const says = aboutRepository(url, token);
      if (trouble.hold?.paths.test(url.pathname)) await trouble.hold.until;
      return says;
    }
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
      const all = installation.repositories;
      return { body: { total_count: all.length, repositories: page(url, all) } };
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
    runs,
    /** Opens a pull request. Nobody is told until announcePull. */
    open(repository: Repository, fields: Partial<FakePull> = {}) {
      const all = pulls.get(repository.id) ?? [];
      const pull: FakePull = {
        number: all.length + 1,
        title: 'Change something',
        body: null,
        branch: 'change-something',
        state: 'open',
        draft: false,
        merged: false,
        fork: 'no',
        commits: [newCommit()],
        reviews: [],
        reviewers: [],
        updated: new Date(Date.UTC(2026, 11, 22)),
        ...fields,
      };
      pulls.set(repository.id, [...all, pull]);
      return pull;
    },
    /** Changes a pull request, a minute after its last change. */
    change(pull: FakePull, fields: Partial<FakePull>) {
      Object.assign(pull, fields, { updated: new Date(+pull.updated + 60_000) });
    },
    addressOf: (repository: Repository, pull: FakePull) =>
      `${process.env.GITHUB_URL}/${repository.full_name}/pull/${pull.number}`,
    rename(repository: Repository, name: string) {
      renamed.set(repository.id, repository.full_name);
      repository.full_name = name;
    },
    /** The signed message that GitHub sends about it. */
    announcePull: (installation: number, repository: Repository, pull: { number: number }) =>
      deliver('pull_request', {
        action: 'synchronize',
        installation: { id: installation },
        repository: { id: repository.id },
        pull_request: { number: pull.number },
      }).expect(202),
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

/** Connects an account, and lets MED or other projects use its first repository. */
export async function useRepository(
  github: FakeGithub,
  world: World,
  {
    projects = ['MED'],
    ...fields
  }: Parameters<FakeGithub['install']>[1] & {
    projects?: string[];
  } = {},
) {
  const { installation, github: shown } = await connectGithub(github, world, fields);
  const repository = github.installations.get(installation)!.repositories[0]!;
  const { id } = shown.repositories.find((one) => one.name === repository.full_name)!;
  for (const key of projects) {
    await world.admin
      .put(`${world.base}/projects/${key}/repositories`, { repositories: [id] })
      .expect(204);
  }
  return { installation, repository, repositoryId: id };
}

type Waiting = { id: string; kind: string; payload: unknown };
export const waitingJobs = (world: World) =>
  asOwner<Waiting>(
    `select id, kind, payload from jobs
     where workspace_id = $1 and finished_at is null and failed_at is null order by created_at`,
    [world.workspaceId],
  );

/** Does what the worker would, until no job is left in the workspace. A job that fails stays. */
export async function runJobs(world: World) {
  for (;;) {
    const waiting = await waitingJobs(world);
    if (waiting.length === 0) return;
    for (const { id, kind, payload } of waiting) {
      const { run, payload: shape } = jobKinds.find((one) => one.name === kind)!;
      await run({ id, workspaceId: world.workspaceId, attempt: 1 }, shape.parse(payload));
      await asOwner('update jobs set finished_at = now() where id = $1', [id]);
    }
  }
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
