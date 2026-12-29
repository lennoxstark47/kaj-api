import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app } from './helpers/world.js';
import request from 'supertest';
import { config } from '../src/config.js';
import { forgetCatalogue, readCatalogue } from '../src/services/ai/catalogue.js';
import { lock, unlock } from '../src/services/ai/key.js';
import { pairFor } from '../src/services/ai/models.js';
import {
  goodKey,
  sharedOpenRouter,
  turnOnAi,
  worldWithAi,
  write,
  written,
  type FakeOpenRouter,
} from './helpers/ai.js';
import { asOwner, createWorld, newAccessToken, type World } from './helpers/world.js';

let router: FakeOpenRouter;
beforeAll(async () => {
  router = await sharedOpenRouter();
});
beforeEach(() => {
  router.asked.length = 0;
  router.state.down = null;
  router.state.reply = () => written('it works');
});
const settings = (world: World) => `${world.base}/ai/settings`;

describe('AI', () => {
  it('is off until an admin turns it on, and nothing is sent before', async () => {
    const world = await createWorld();
    const { body } = await world.admin.get(settings(world)).expect(200);
    expect(body).toMatchObject({
      enabled: false,
      key: null,
      first: 'deepseek/deepseek-v4.1-flash-1214',
      second: 'qwen/qwen4-35b-a3b',
      monthlyLimitCents: 500,
      spentThisMonth: 0,
    });
    expect((await world.viewer.get(`${world.base}/`)).body.ai).toBe(false);
    await write(world).expect(409);
    // Everything that code does by itself goes on.
    const check = await world.developer
      .post(`${world.base}/projects/MED/ticket-check`, {
        type: 'task',
        title: 'টাকা ফেরত',
        description: 'টাকা ফেরত দিন।',
      })
      .expect(200);
    expect(check.body).toMatchObject({ checked: false, otherLanguage: true });
    const { body: refused } = await world.admin
      .patch(settings(world), { enabled: true })
      .expect(409);
    expect(refused.error.code).toBe('ai_key_missing');
    // A key that is saved while AI stays off isn't sent anywhere either.
    await world.admin.patch(settings(world), { key: goodKey }).expect(200);
    expect(router.asked).toEqual([]);

    await world.admin.patch(settings(world), { enabled: true }).expect(200);
    expect(router.asked.map((one) => one.path)).toEqual(['/api/v1/key']);
    expect((await world.viewer.get(`${world.base}/`)).body.ai).toBe(true);
    await write(world).expect(200);

    router.asked.length = 0;
    await world.admin.patch(settings(world), { enabled: false }).expect(200);
    await write(world).expect(409);
    await write(world, { description: 'Something new' }).expect(409);
    expect(router.asked).toEqual([]);
  });

  it('isn’t turned on with a key that OpenRouter doesn’t know, or can’t check', async () => {
    const world = await createWorld();
    const wrong = { enabled: true, key: 'sk-or-v1-wrong-wrong-wrong' };
    const { body } = await world.admin.patch(settings(world), wrong).expect(400);
    expect(body.error.details.fields.key).toMatch(/doesn’t know this key/);
    router.state.down = 500;
    await world.admin.patch(settings(world), { ...wrong, key: goodKey }).expect(503);
    expect((await world.admin.get(settings(world))).body).toMatchObject({
      enabled: false,
      key: null,
    });
  });

  it('stops when the key is taken away', async () => {
    const world = await worldWithAi();
    const { body } = await world.admin.patch(settings(world), { key: null }).expect(200);
    expect(body).toMatchObject({ enabled: false, key: null });
    await write(world).expect(409);
  });
});

describe('the key', () => {
  it('is encrypted, and in no answer, history or log', async () => {
    const written: string[] = [];
    const real = process.stdout.write.bind(process.stdout);
    process.stdout.write = (text: string) => {
      written.push(String(text));
      return true;
    };
    const world = await createWorld();
    let answers: string;
    try {
      const all = [
        await world.admin.patch(settings(world), { enabled: true, key: goodKey }),
        await world.admin.get(settings(world)),
        await world.admin.get(`${world.base}/`),
        await write(world),
        await world.admin.patch(settings(world), { key: `${goodKey} with a space` }),
      ];
      answers = all.map((one) => one.text).join();
    } finally {
      process.stdout.write = real;
    }
    expect(answers).not.toContain(goodKey);
    expect(written.join('')).not.toContain(goodKey);
    // Every row of every table, as text.
    const tables = await asOwner<{ t: string }>(
      `select tablename as t from pg_tables where schemaname = 'public'`,
    );
    for (const { t } of tables) {
      const [found] = await asOwner<{ n: string }>(
        `select count(*) n from "${t}" x where x::text like '%' || $1 || '%'`,
        [goodKey],
      );
      expect(Number(found!.n), t).toBe(0);
    }
    const { body } = await world.admin.get(settings(world));
    expect(body.key).toEqual({
      setBy: { id: world.admin.id, name: 'Admin' },
      setAt: expect.any(String),
    });
  });

  it('opens only in its own workspace, and with the same KAJ_SECRET', async () => {
    const [a, b] = ['a', 'b'];
    const locked = lock(goodKey, a);
    expect(unlock(locked, a)).toBe(goodKey);
    expect(unlock(locked, b)).toBeNull();
    expect(lock(goodKey, a)).not.toBe(locked);
    expect(unlock(`${locked.slice(0, -2)}xx`, a)).toBeNull();
    expect(unlock('v1.', a)).toBeNull();

    const world = await worldWithAi();
    const secret = config().KAJ_SECRET;
    config().KAJ_SECRET = 'another-secret-0123456789-0123456789';
    try {
      expect(unlock(locked, a)).toBeNull();
    } finally {
      config().KAJ_SECRET = secret;
    }
    // Copied into another workspace's row by someone with the database, it can't be used there.
    const other = await worldWithAi();
    await asOwner(
      `update ai_settings set key_encrypted = (select key_encrypted from ai_settings where workspace_id = $1)
       where workspace_id = $2`,
      [world.workspaceId, other.workspaceId],
    );
    const { body } = await write(other).expect(503);
    expect(body.error.code).toBe('ai_key');
  });

  it('can’t be reached with Claude’s token', async () => {
    const world = await worldWithAi();
    const { token } = await newAccessToken(world.admin, world);
    const { status } = await request(app)
      .get(`/api/v1${settings(world)}`)
      .set('authorization', `Bearer ${token}`);
    expect(status).toBe(401);
  });
});

describe('changes', () => {
  it('are in history, without the key', async () => {
    const world = await worldWithAi();
    await world.admin
      .patch(settings(world), { monthlyLimitCents: 250, first: 'google/gemma-4-26b-a4b-it' })
      .expect(200);
    await world.admin.patch(settings(world), { monthlyLimitCents: 250 }).expect(200);
    const rows = await asOwner(
      `select action, field, new_value from activity
       where workspace_id = $1 and action like 'workspace.ai%' order by created_at, field nulls last`,
      [world.workspaceId],
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { action: 'workspace.ai', field: 'enabled', new_value: true },
        { action: 'workspace.ai_key', field: null, new_value: 'saved' },
        { action: 'workspace.ai', field: 'monthlyLimitCents', new_value: 250 },
        { action: 'workspace.ai', field: 'first', new_value: 'google/gemma-4-26b-a4b-it' },
      ]),
    );
    expect(rows).toHaveLength(4);
    await write(world).expect(200);
    expect(router.questions().at(-1)!.body!.models[0]).toBe('google/gemma-4-26b-a4b-it');
  });

  it('refuse a model that Kaj doesn’t know, and the same one twice', async () => {
    const world = await worldWithAi();
    for (const body of [
      { first: 'someone/else' },
      { second: 'deepseek/deepseek-v4.1-flash-1214' },
      { monthlyLimitCents: -1 },
      { monthlyLimitCents: 1.5 },
    ]) {
      await world.admin.patch(settings(world), body).expect(400);
    }
    // A model that a later version of Kaj leaves out is replaced by Kaj's own choice.
    expect(pairFor('write', { first: 'someone/else', second: 'qwen/qwen4-35b-a3b' })).toEqual({
      first: 'deepseek/deepseek-v4.1-flash-1214',
      second: 'qwen/qwen4-35b-a3b',
    });
  });
});

describe('the list of models', () => {
  const [first, second] = ['deepseek/deepseek-v4.1-flash-1214', 'qwen/qwen4-35b-a3b'] as const;
  const same = { model: second, in: 0.02, out: 0.15 };
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
    await turnOnAi(world);
  });
  beforeEach(() => forgetCatalogue());
  afterAll(() => forgetCatalogue());
  const problems = async () => (await world.admin.get(settings(world))).body.problems;

  it('is read once a day, and says when one is gone or costs more', async () => {
    router.state.offers = [{ model: first, in: 0.02, out: 0.1 }, same];
    const now = Date.now();
    await readCatalogue(now);
    await readCatalogue(now + 23 * 3_600_000);
    expect(router.asked).toEqual([{ path: '/api/v1/endpoints/zdr', key: undefined, body: null }]);
    expect(await problems()).toEqual([]);

    router.state.offers = [{ model: second, in: 0.05, out: 0.15 }];
    await readCatalogue(now + 25 * 3_600_000);
    expect(await problems()).toEqual([
      { model: first, problem: 'gone' },
      { model: second, problem: 'dearer' },
    ]);
  });

  it('looks at every provider that Kaj may use, and at no other', async () => {
    const cheap = { model: first, in: 0.02, out: 0.1 };
    // One that asks more doesn't matter while another asks the same as before.
    router.state.offers = [{ model: first, in: 0.15, out: 0.6 }, cheap, same];
    await readCatalogue();
    expect(await problems()).toEqual([]);

    // The cheap one ignores the schema, so Kaj's questions never go there.
    const dearer = { model: first, in: 0.04, out: 0.3 };
    router.state.offers = [{ ...cheap, supports: ['max_tokens', 'temperature'] }, dearer, same];
    forgetCatalogue();
    await readCatalogue();
    expect(await problems()).toEqual([{ model: first, problem: 'dearer' }]);

    // Above the most that Kaj pays, it is as good as gone.
    router.state.offers = [{ model: first, in: 0.15, out: 0.6 }, same];
    forgetCatalogue();
    await readCatalogue();
    expect(await problems()).toEqual([{ model: first, problem: 'gone' }]);
  });
});
