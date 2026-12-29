import { randomInt, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { log, safeError } from '../src/http/log.js';
import { appToken } from '../src/services/github/api.js';
import { askForMissedMessages, forgetLastLook } from '../src/services/github/missed.js';
import { forgetOldMessages } from '../src/services/github/receive.js';
import { githubSettings } from '../src/services/github/settings.js';
import { signatureFits } from '../src/services/github/signature.js';
import { deliver, signatureOf, standInForGithub, type Asked } from './helpers/github.js';
import { app, asOwner, createWorld, type World } from './helpers/world.js';

const commit = 'a'.repeat(40);
let world: World;
let other: World;
let installation: number;
let foreign: number;

const connect = async (to: World) => {
  const id = randomInt(10_000_000_000, 90_000_000_000);
  await asOwner(
    `insert into github_installations (workspace_id, installation_id, account_name, account_type, connected_by)
     values ($1, $2, 'shebok-health', 'Organization', $3)`,
    [to.workspaceId, id, to.admin.id],
  );
  return id;
};
beforeAll(async () => {
  [world, other] = await Promise.all([createWorld(), createWorld()]);
  [installation, foreign] = await Promise.all([connect(world), connect(other)]);
});
// Waiting jobs would be taken by the worker in tests/jobs.test.ts, so they only exist a moment and
// belong to suspended workspaces, whose jobs nobody takes.
beforeAll(async () => {
  await asOwner('update workspaces set suspended_at = now() where id = any($1)', [
    [world.workspaceId, other.workspaceId],
  ]);
});
const jobsOf = (of: World) =>
  asOwner<{ kind: string; payload: object }>(
    'select kind, payload from jobs where workspace_id = $1 order by created_at',
    [of.workspaceId],
  );
beforeEach(() =>
  asOwner('delete from jobs where workspace_id = any($1)', [
    [world.workspaceId, other.workspaceId],
  ]),
);
const known = async (delivery: string) =>
  (await asOwner('select 1 from github_deliveries where id = $1', [delivery])).length === 1;

const from = (id = installation) => ({ installation: { id }, repository: { id: 77 } });
const pullRequest = (number = 218, id = installation) => ({
  action: 'opened',
  ...from(id),
  pull_request: { number, title: 'SECRET-TITLE MED-1', body: 'SECRET-BODY' },
  sender: { id: 5, login: 'arif-h' },
});

describe('the signature', () => {
  it("fits GitHub's own published example", () => {
    const secret = "It's a Secret to Everybody";
    const body = Buffer.from('Hello, World!');
    const header = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
    expect(signatureFits(secret, body, header)).toBe(true);
    expect(signatureFits(secret, Buffer.from('Hello, World'), header)).toBe(false);
    expect(signatureFits(`${secret}!`, body, header)).toBe(false);
  });

  const text = JSON.stringify(pullRequest());
  it.each([
    ['missing', null],
    ['empty', ''],
    ['made with another secret', signatureOf(text, 'another secret entirely')],
    ['of another message', signatureOf(`${text} `)],
    ['changed in one place', signatureOf(text).replace(/.$/, (c) => (c === '0' ? '1' : '0'))],
    ['cut short', signatureOf(text).slice(0, -2)],
    ['the old kind', signatureOf(text).replace('sha256', 'sha1')],
  ])('is refused when %s, and nothing is kept', async (_what, signature) => {
    const delivery = randomUUID();
    const response = await deliver('pull_request', pullRequest(), { delivery, signature });
    expect(response.status).toBe(401);
    expect(await known(delivery)).toBe(false);
    expect(await jobsOf(world)).toEqual([]);
  });

  it('covers the exact bytes, not what they mean', async () => {
    const body = JSON.stringify(pullRequest(), null, 2);
    await deliver('pull_request', {}, { body }).expect(202);
    await deliver('pull_request', {}, { body, signature: signatureOf(text) }).expect(401);
  });

  it('is checked before anything is read', async () => {
    const response = await deliver('pull_request', {}, { body: '{not json', signature: null });
    expect(response.status).toBe(401);
    await deliver('pull_request', {}, { body: '{not json' }).expect(400);
  });
});

describe('a message', () => {
  it('about a pull request saves one job, with numbers only', async () => {
    const response = await deliver('pull_request', pullRequest());
    expect(response.status).toBe(202);
    expect(response.text).toBe('');
    await deliver('pull_request_review', pullRequest(219)).expect(202);
    expect(await jobsOf(world)).toEqual([
      { kind: 'github.pull_request', payload: { repository: 77, number: 218 } },
      { kind: 'github.pull_request', payload: { repository: 77, number: 219 } },
    ]);
    expect(await jobsOf(other)).toEqual([]);
  });

  it('about checks saves the commit, also for a fork', async () => {
    const check = { head_sha: commit, pull_requests: [] };
    await deliver('check_suite', { action: 'completed', ...from(), check_suite: check });
    await deliver('check_run', {
      action: 'created',
      ...from(),
      check_run: { ...check, head_sha: 'b'.repeat(40) },
    });
    expect(await jobsOf(world)).toEqual([
      { kind: 'github.checks', payload: { repository: 77, commit } },
      { kind: 'github.checks', payload: { repository: 77, commit: 'b'.repeat(40) } },
    ]);
  });

  it('that comes as a form is read as well', async () => {
    const body = new URLSearchParams({ payload: JSON.stringify(pullRequest()) }).toString();
    const type = 'application/x-www-form-urlencoded';
    await deliver('pull_request', {}, { body, type }).expect(202);
    expect(await jobsOf(world)).toHaveLength(1);
  });

  it('sent twice does nothing the second time, even at the same moment', async () => {
    const delivery = randomUUID();
    const send = () => deliver('pull_request', pullRequest(), { delivery });
    const answers = await Promise.all([send(), send(), send()]);
    expect(answers.map((answer) => answer.status)).toEqual([202, 202, 202]);
    expect(await jobsOf(world)).toHaveLength(1);
    await asOwner('delete from jobs where workspace_id = $1', [world.workspaceId]);
    await send().expect(202);
    expect(await jobsOf(world)).toEqual([]);
  });

  it('adds no second job while an equal one is waiting', async () => {
    for (let n = 0; n < 3; n += 1) await deliver('pull_request', pullRequest()).expect(202);
    expect(await jobsOf(world)).toHaveLength(1);
    // Once it was taken, it may have asked GitHub too early, so the next message needs its own.
    await asOwner(
      `update jobs set attempts = 1, taken_until = now() + interval '5 minutes' where workspace_id = $1`,
      [world.workspaceId],
    );
    await deliver('pull_request', pullRequest()).expect(202);
    expect(await jobsOf(world)).toHaveLength(2);
  });

  it('goes to the workspace of its installation, and to no other', async () => {
    await deliver('pull_request', pullRequest(1, foreign)).expect(202);
    expect(await jobsOf(world)).toEqual([]);
    expect(await jobsOf(other)).toHaveLength(1);
  });

  it('for an installation nobody connected, or one that was removed, does nothing', async () => {
    const delivery = randomUUID();
    await deliver('pull_request', pullRequest(1, 123), { delivery }).expect(202);
    expect(await known(delivery)).toBe(true);
    const gone = await connect(world);
    await asOwner('update github_installations set removed_at = now() where installation_id = $1', [
      gone,
    ]);
    await deliver('pull_request', pullRequest(1, gone)).expect(202);
    expect(await jobsOf(world)).toEqual([]);
  });

  it.each(['ping', 'push', 'issues', 'something_new', ''])(
    'called "%s" is ignored',
    async (event) => {
      const delivery = randomUUID();
      await deliver(event, { ...from(), zen: 'Keep it simple' }, { delivery }).expect(202);
      expect(await known(delivery)).toBe(false);
      expect(await jobsOf(world)).toEqual([]);
    },
  );

  it('that Kaj should understand but does not is refused, and nothing is kept', async () => {
    const delivery = randomUUID();
    await deliver('pull_request', { action: 'opened' }, { delivery }).expect(400);
    const odd = { ...from(), check_run: { head_sha: '../../user' } };
    await deliver('check_run', odd, { delivery }).expect(400);
    expect(await known(delivery)).toBe(false);
    await deliver('pull_request', pullRequest(), { delivery: 'not-a-number' }).expect(400);
  });

  it('of more than 5 MB is refused', async () => {
    const message = { ...pullRequest(), padding: 'x'.repeat(5 * 1024 * 1024) };
    await deliver('pull_request', message).expect(413);
  });

  it('about a new installation keeps who installed it', async () => {
    const id = randomInt(10_000_000_000, 90_000_000_000);
    const message = {
      action: 'created',
      installation: { id, account: { login: 'shebok-labs' } },
      sender: { id: 583231 },
    };
    await deliver('installation', message).expect(202);
    const kept = () =>
      asOwner(
        'select account_name, installed_by from github_new_installations where installation_id = $1',
        [id],
      );
    expect(await kept()).toEqual([{ account_name: 'shebok-labs', installed_by: '583231' }]);
    // The first is the one that counts.
    await deliver('installation', { ...message, sender: { id: 666 } }).expect(202);
    expect(await kept()).toEqual([{ account_name: 'shebok-labs', installed_by: '583231' }]);
  });

  it('about a request that an owner approved also keeps who asked', async () => {
    const id = randomInt(10_000_000_000, 90_000_000_000);
    const message = {
      action: 'created',
      installation: { id, account: { login: 'shebok-labs' } },
      sender: { id: 583231 },
      requester: { id: 583299 },
    };
    await deliver('installation', message).expect(202);
    const kept = (installation: number) =>
      asOwner(
        'select installed_by, requested_by from github_new_installations where installation_id = $1',
        [installation],
      );
    expect(await kept(id)).toEqual([{ installed_by: '583231', requested_by: '583299' }]);
    // GitHub says null when nobody asked.
    const own = { ...message, installation: { ...message.installation, id: id + 1 } };
    await deliver('installation', { ...own, requester: null }).expect(202);
    expect(await kept(id + 1)).toEqual([{ installed_by: '583231', requested_by: null }]);
  });

  it('about a connected installation saves a job, and nothing about who installed it', async () => {
    const message = {
      action: 'suspend',
      installation: { id: installation, account: { login: 'shebok-health' } },
      sender: { id: 1 },
    };
    await deliver('installation', message).expect(202);
    expect(await jobsOf(world)).toEqual([
      { kind: 'github.installation', payload: { installation } },
    ]);
    expect(
      await asOwner('select 1 from github_new_installations where installation_id = $1', [
        installation,
      ]),
    ).toEqual([]);
  });

  it('never reaches the logs', async () => {
    const lines: string[] = [];
    const level = log.level;
    const stream = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        lines.push(chunk.toString());
        done();
      },
    });
    const symbol = Object.getOwnPropertySymbols(log).find(
      (s) => String(s) === 'Symbol(pino.stream)',
    )!;
    const target = log as unknown as Record<symbol, unknown>;
    const original = target[symbol];
    target[symbol] = stream;
    log.level = 'info';
    try {
      await deliver('pull_request', pullRequest()).expect(202);
      await deliver('pull_request', { pull_request: { title: 'SECRET-TITLE' } }).expect(400);
      await deliver('pull_request', pullRequest(), { signature: null }).expect(401);
    } finally {
      log.level = level;
      target[symbol] = original;
    }
    expect(lines).toHaveLength(3);
    expect(lines.join('')).toContain('POST /api/webhooks/github');
    expect(lines.join('')).not.toMatch(/SECRET|arif-h|sha256/);
  });

  it('works only with POST', async () => {
    await request(app).get('/api/webhooks/github').expect(404);
    await request(app).put('/api/webhooks/github').send({}).expect(403);
  });
});

it('forgets messages after 7 days, and installations nobody connected after one, or 30 if asked for', async () => {
  const [old, recent] = [randomUUID(), randomUUID()];
  await asOwner(
    `insert into github_deliveries (id, created_at) values ($1, now() - interval '8 days'), ($2, now() - interval '6 days')`,
    [old, recent],
  );
  const ids = [1e10, 3e10, 5e10, 7e10].map((from) => randomInt(from, from + 1e10));
  await asOwner(
    `insert into github_new_installations (installation_id, account_name, installed_by, requested_by, created_at)
     values ($1, 'x', 1, null, now() - interval '25 hours'), ($2, 'x', 1, null, now() - interval '23 hours'),
       ($3, 'x', 1, 2, now() - interval '31 days'), ($4, 'x', 1, 2, now() - interval '29 days')`,
    ids,
  );
  await forgetOldMessages();
  expect([await known(old), await known(recent)]).toEqual([false, true]);
  const left = await asOwner<{ id: string }>(
    'select installation_id as id from github_new_installations where installation_id = any($1)',
    [ids],
  );
  expect(left.map((row) => Number(row.id)).sort()).toEqual([ids[1], ids[3]]);
});

describe('messages that GitHub could not deliver', () => {
  type Delivery = { id: number; guid: string; hours: number; status: number };
  let github: Awaited<ReturnType<typeof standInForGithub>> | undefined;
  beforeEach(() => forgetLastLook());
  afterEach(async () => {
    await github?.stop();
    github = undefined;
  });

  /** Pages of deliveries, newest first, as GitHub gives them. */
  const withPages = async (
    pages: Delivery[][],
    onPost: (asked: Asked) => object = () => ({ status: 202 }),
  ) => {
    github = await standInForGithub((asked) => {
      if (asked.method === 'POST') return onPost(asked);
      const page = Number(new URL(asked.path, 'http://x').searchParams.get('cursor') ?? 0);
      const body = (pages[page] ?? []).map(({ id, guid, hours, status }) => ({
        id,
        guid,
        delivered_at: new Date(Date.now() - hours * 3_600_000).toISOString(),
        redelivery: false,
        duration: 0.1,
        status: status === 202 ? 'Accepted' : 'Failed',
        status_code: status,
        event: 'pull_request',
        action: 'opened',
        installation_id: 1,
        repository_id: 77,
      }));
      const more = page + 1 < pages.length;
      // An address that is not GitHub's, to prove that only the cursor is used.
      const link = `<http://elsewhere.invalid/app/hook/deliveries?per_page=100&cursor=${page + 1}>; rel="next"`;
      return { body, headers: more ? { link } : {} };
    });
    return github;
  };
  const posts = () => github!.asked.filter((one) => one.method === 'POST').map((one) => one.path);
  const again = (id: number) => `/app/hook/deliveries/${id}/attempts`;

  it('are asked for again, oldest first, unless a later try arrived', async () => {
    await withPages([
      [
        { id: 9, guid: 'c', hours: 1, status: 202 },
        { id: 8, guid: 'b', hours: 2, status: 502 },
        { id: 7, guid: 'c', hours: 3, status: 500 },
      ],
      [
        { id: 6, guid: 'b', hours: 4, status: 0 },
        { id: 5, guid: 'a', hours: 5, status: 401 },
        { id: 4, guid: 'd', hours: 6, status: 202 },
      ],
    ]);
    expect(await askForMissedMessages(0)).toBe(2);
    expect(posts()).toEqual([again(5), again(8)]);
  });

  it('are asked for by their exact number, also when JavaScript would round it', async () => {
    const guid = randomUUID();
    const at = new Date().toISOString();
    github = await standInForGithub(({ method }) =>
      method === 'POST'
        ? { status: 202 }
        : {
            text: `[{"id":1234567890123456789,"guid":"${guid}","delivered_at":"${at}","status_code":403}]`,
          },
    );
    expect(await askForMissedMessages(0)).toBe(1);
    expect(posts()).toEqual(['/app/hook/deliveries/1234567890123456789/attempts']);
  });

  it('leave a line in the log that says what GitHub answered', async () => {
    await withPages([[]]);
    await github!.stop();
    github = await standInForGithub(() => ({ status: 401, body: { message: 'SECRET' } }));
    const error: unknown = await askForMissedMessages(0).catch((problem: unknown) => problem);
    const line = JSON.stringify(safeError(error));
    expect(line).toContain('GitHub answered 401 to list deliveries');
    expect(line).not.toContain('SECRET');
    expect(JSON.stringify(safeError(new Error('SECRET')))).not.toContain('SECRET');
  });

  it('leave the name of a field that is not as documented in the log, without its value', async () => {
    const odd = { id: 1, guid: 'a', delivered_at: new Date().toISOString(), status_code: 'SECRET' };
    github = await standInForGithub(() => ({ body: [odd] }));
    const error: unknown = await askForMissedMessages(0).catch((problem: unknown) => problem);
    const line = JSON.stringify(safeError(error));
    expect(line).toContain('unexpected in \\"0.status_code\\"');
    expect(line).not.toContain('SECRET');
  });

  it('are asked for with a token of the app itself', async () => {
    const { asked } = await withPages([[]]);
    await askForMissedMessages(0);
    const { headers, path } = asked[0]!;
    expect(path).toBe('/app/hook/deliveries?per_page=100');
    expect(headers['user-agent']).toBe('Kaj');
    const [head, claims, signature] = headers.authorization!.replace('Bearer ', '').split('.');
    const read = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
    expect(read(head!)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const { iat, exp, iss } = read(claims!);
    expect(iss).toBe('4242');
    expect(exp - iat).toBe(600);
    const { createPublicKey, verify } = await import('node:crypto');
    const key = createPublicKey(inject('githubKey'));
    const signed = Buffer.from(`${head}.${claims}`);
    expect(verify('RSA-SHA256', signed, key, Buffer.from(signature!, 'base64url'))).toBe(true);
    expect(appToken(githubSettings()!)).not.toContain('PRIVATE');
  });

  it('are looked for 3 days back at first, and later only since the last look', async () => {
    const pages: Delivery[][] = [
      [{ id: 3, guid: 'new', hours: 1, status: 500 }],
      [{ id: 2, guid: 'older', hours: 50, status: 500 }],
      [{ id: 1, guid: 'too old', hours: 80, status: 500 }],
      [{ id: 0, guid: 'never read', hours: 90, status: 500 }],
    ];
    const { asked } = await withPages(pages);
    await askForMissedMessages(0);
    expect(asked.filter((one) => one.method === 'GET')).toHaveLength(3);
    expect(posts()).toEqual([again(2), again(3)]);
    asked.length = 0;
    await askForMissedMessages(0);
    expect(asked.filter((one) => one.method === 'GET')).toHaveLength(2);
    expect(posts()).toEqual([again(3)]);
  });

  it('are left for the next look when GitHub says to wait, which then looks as far back', async () => {
    const pages = [
      [
        { id: 2, guid: 'b', hours: 40, status: 500 },
        { id: 1, guid: 'a', hours: 50, status: 500 },
      ],
    ];
    await withPages(pages, () => ({ status: 429, headers: { 'retry-after': '60' } }));
    await expect(askForMissedMessages(0)).rejects.toMatchObject({ message: 'Told to wait' });
    expect(posts()).toHaveLength(1);
    await github!.stop();
    await withPages(pages);
    expect(await askForMissedMessages(0)).toBe(2);
  });

  it("don't stop at one that can't be sent again, and the error holds no address", async () => {
    const pages = [
      [
        { id: 2, guid: 'b', hours: 1, status: 500 },
        { id: 1, guid: 'a', hours: 2, status: 500 },
      ],
    ];
    await withPages(pages, ({ path }) => ({ status: path === again(1) ? 422 : 202 }));
    await expect(askForMissedMessages(0)).rejects.toThrow(
      /^GitHub answered 422 to send a delivery again$/,
    );
    expect(posts()).toEqual([again(1), again(2)]);
  });
});

describe('without the GitHub settings', () => {
  const names = Object.keys(process.env).filter((name) => name.startsWith('GITHUB_'));
  const kept = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  afterEach(() => {
    Object.assign(process.env, kept);
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  const load = async () => {
    vi.resetModules();
    return import('../src/config.js');
  };

  it('the address does not exist, and nothing outside is contacted', async () => {
    for (const name of names) process.env[name] = '';
    const outside = vi.fn();
    vi.stubGlobal('fetch', outside);
    vi.resetModules();
    const { createApp } = await import('../src/http/app.js');
    const missed = await import('../src/services/github/missed.js');
    const body = JSON.stringify(pullRequest());
    const response = await request(createApp())
      .post('/api/webhooks/github')
      .set('x-hub-signature-256', signatureOf(body, String(kept.GITHUB_WEBHOOK_SECRET)))
      .send(body);
    expect(response.status).toBe(404);
    expect(await missed.askForMissedMessages(0)).toBe(0);
    expect(outside).not.toHaveBeenCalled();
  });

  it('says which are missing when only some are there, without their values', async () => {
    process.env.GITHUB_CLIENT_SECRET = '';
    process.env.GITHUB_APP_SLUG = '';
    const { config } = await load();
    expect(() => config()).toThrow(/GITHUB_APP_SLUG, GITHUB_CLIENT_SECRET must be set too/);
    expect(() => config()).not.toThrow(/test-only-webhook-secret/);
  });

  it('accepts the private key as a file or in one line, and refuses anything else', async () => {
    process.env.GITHUB_PRIVATE_KEY = inject('githubKey');
    expect((await load()).config().GITHUB_PRIVATE_KEY?.asymmetricKeyType).toBe('rsa');
    process.env.GITHUB_PRIVATE_KEY = 'bm90IGEga2V5';
    const { config } = await load();
    expect(() => config()).toThrow(/GITHUB_PRIVATE_KEY is not a private key/);
    expect(() => config()).not.toThrow(/bm90/);
  });
});
