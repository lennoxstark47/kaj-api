import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { rule, ruleList } from '../src/contract/index.js';
import { asOwner, createWorld, type Person, type World } from './helpers/world.js';

/* Making and changing automation rules. What they do is in automation.test.ts. */

type Rule = z.infer<typeof rule>;
type List = z.infer<typeof ruleList>;

let world: World;
const rulesPath = () => `${world.base}/projects/MED/rules`;
const comment = { trigger: { kind: 'comment' } };
const raise = { kind: 'priority', priority: 'high' };
const make = async (fields: object = {}, person: Person = world.manager) =>
  (
    await person
      .post(rulesPath(), { name: 'A rule', ...comment, actions: [raise], ...fields })
      .expect(201)
  ).body as Rule;
const list = async () => (await world.manager.get(rulesPath()).expect(200)).body as List;
const find = async (id: string) => (await list()).rules.find((one) => one.id === id)!;
const history = async () =>
  (
    await asOwner<{ action: string }>(
      `select action from activity where workspace_id = $1 and action like 'rule.%' order by created_at`,
      [world.workspaceId],
    )
  ).map((row) => row.action);

beforeEach(async () => {
  world = await createWorld();
});

describe('a rule', () => {
  it('is off until someone turns it on, and acts for whoever saved it last', async () => {
    const made = await make({ name: '  Two   words ' });
    expect(made).toMatchObject({
      name: 'Two words',
      enabled: false,
      actsFor: { id: world.manager.id, name: 'Manager' },
      conditions: [],
      paused: null,
      lastRun: null,
      version: 1,
    });
    const { body } = await world.admin
      .patch(`${world.base}/rules/${made.id}`, { version: 1, enabled: true })
      .expect(200);
    expect(body).toMatchObject({ enabled: true, actsFor: { name: 'Admin' }, version: 2 });
    expect(await history()).toEqual(['rule.created', 'rule.turned_on']);
  });

  it('is refused if someone else saved first', async () => {
    const { id } = await make();
    await world.manager.patch(`${world.base}/rules/${id}`, { version: 1, name: 'B' }).expect(200);
    const late = await world.admin.patch(`${world.base}/rules/${id}`, { version: 1, name: 'C' });
    expect(late.status).toBe(409);
    expect(await find(id)).toMatchObject({ name: 'B', actsFor: { name: 'Manager' } });
  });

  it('keeps its order, and a list that changed is refused', async () => {
    const [a, b, c] = [
      await make({ name: 'A' }),
      await make({ name: 'B' }),
      await make({ name: 'C' }),
    ];
    const order = (rules: string[]) => world.manager.put(`${rulesPath()}/order`, { rules });
    await order([c.id, a.id, b.id]).expect(200);
    expect((await list()).rules.map((one) => one.name)).toEqual(['C', 'A', 'B']);
    for (const wrong of [
      [a.id, b.id],
      [a.id, a.id, b.id],
      [a.id, b.id, crypto.randomUUID()],
    ]) {
      await order(wrong).expect(409);
    }
  });

  it('can be removed, and its log can still be opened from history', async () => {
    const { id } = await make({ enabled: true });
    await world.manager.delete(`${world.base}/rules/${id}`).expect(204);
    expect((await list()).rules).toEqual([]);
    await world.manager.delete(`${world.base}/rules/${id}`).expect(404);
    await world.manager
      .patch(`${world.base}/rules/${id}`, { version: 2, enabled: true })
      .expect(404);
    const { body } = await world.developer.get(`${world.base}/rules/${id}/runs`).expect(200);
    expect(body).toMatchObject({ rule: { removed: true, enabled: false }, runs: [] });
  });

  it('stops at 20 that are on', async () => {
    for (let n = 0; n < 20; n += 1) await make({ enabled: true });
    const off = await make();
    const turnOn = world.manager.patch(`${world.base}/rules/${off.id}`, {
      version: 1,
      enabled: true,
    });
    const refused = await turnOn;
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('too_many_rules');
    await world.manager
      .post(rulesPath(), { name: 'x', ...comment, actions: [raise], enabled: true })
      .expect(409);
    // One that is on can still be changed.
    const { id, version } = (await list()).rules[0]!;
    await world.manager.patch(`${world.base}/rules/${id}`, { version, name: 'Y' }).expect(200);
  });

  it("can't be made in an archived project", async () => {
    await world.manager.patch(`${world.base}/projects/MED`, { archived: true }).expect(200);
    await world.manager.post(rulesPath(), { name: 'x', ...comment, actions: [raise] }).expect(409);
  });

  it('is hidden from viewers in history, and shown to developers', async () => {
    await make();
    const seen = async (person: Person) =>
      (
        (await person.get(`${world.base}/projects/MED/activity`).expect(200)).body as {
          changes: { action: string }[];
        }
      ).changes.some((change) => change.action.startsWith('rule.'));
    expect(await seen(world.viewer)).toBe(false);
    expect(await seen(world.developer)).toBe(true);
  });
});

describe('what a rule names', () => {
  /** The ids of another project, in the same workspace or another. */
  async function idsOf(owner: World, key: string) {
    const { body } = await owner.manager
      .post(`${owner.base}/projects`, { name: 'Other', key })
      .expect(201);
    const issue = (fields: object) =>
      owner.manager
        .post(`${owner.base}/issues`, { project: key, title: 'x', ...fields })
        .expect(201);
    const epic = (await issue({ type: 'epic' })).body as { id: string };
    await issue({ type: 'task', labels: ['Theirs'] });
    const { choices } = (await owner.manager.get(`${owner.base}/projects/${key}/rules`))
      .body as List;
    return {
      status: (body as { statuses: { id: string }[] }).statuses[0]!.id,
      epic: epic.id,
      label: choices.labels[0]!.id,
      // In the workspace, but not in MED.
      person: owner.member.id,
    };
  }

  it('must be in its own project', async () => {
    const theirs = [await idsOf(world, 'RID'), await idsOf(await createWorld(), 'RID')];
    for (const { status, epic, label, person } of theirs) {
      const wrong: object[] = [
        { trigger: { kind: 'status', from: status } },
        { trigger: { kind: 'status', to: status } },
        { conditions: [{ field: 'status', is: 'is', value: status }] },
        { conditions: [{ field: 'assignee', is: 'is', value: person }] },
        { conditions: [{ field: 'label', is: 'is_not', value: label }] },
        { conditions: [{ field: 'epic', is: 'is', value: epic }] },
        { actions: [{ kind: 'status', statusId: status }] },
        { actions: [{ kind: 'assign', to: person }] },
        { actions: [{ kind: 'add_label', labelId: label }] },
        { actions: [{ kind: 'remove_label', labelId: label }] },
      ];
      const { id } = await make();
      for (const fields of wrong) {
        const body = { name: 'A rule', ...comment, actions: [raise], ...fields };
        const made = await world.manager.post(rulesPath(), body);
        expect(made.status, JSON.stringify(fields)).toBe(400);
        const { version } = await find(id);
        const changed = await world.manager.patch(`${world.base}/rules/${id}`, {
          version,
          ...fields,
        });
        expect(changed.status, JSON.stringify(fields)).toBe(400);
      }
      await world.manager.delete(`${world.base}/rules/${id}`).expect(204);
    }
  });

  it('must make sense', async () => {
    const { choices } = await list();
    const [todo] = choices.statuses;
    const wrong: object[] = [
      { actions: [] },
      { actions: Array(6).fill({ kind: 'comment', body: 'x' }) },
      { conditions: Array(6).fill({ field: 'type', is: 'is', value: 'bug' }) },
      { conditions: [{ field: 'assignee', is: 'is_not', value: null }] },
      { conditions: [{ field: 'type', is: 'is', value: 'toString' }] },
      { trigger: { kind: 'status', from: todo!.id, to: todo!.id } },
      { trigger: { kind: 'pull_opened', branch: '*/main' } },
      { trigger: { kind: 'webhook' } },
      { trigger: { kind: 'comment', extra: 1 } },
      { actions: [raise, { kind: 'priority', priority: 'low' }] },
      { actions: [{ kind: 'comment', body: 'See {pull request}' }] },
      { actions: [{ kind: 'comment', body: '   ' }] },
      { actions: [{ kind: 'archive' }] },
      { name: '' },
    ];
    for (const fields of wrong) {
      const body = { name: 'A rule', ...comment, actions: [raise], ...fields };
      const { status } = await world.manager.post(rulesPath(), body);
      expect(status, JSON.stringify(fields)).toBe(400);
    }
    for (const branch of ['main', 'release/*', '*']) {
      await make({ trigger: { kind: 'pull_merged', branch } });
    }
  });
});

describe('a rule pauses', () => {
  let second: Person;
  beforeEach(async () => {
    second = world.member;
    await world.manager
      .put(`${world.base}/projects/MED/members/${second.id}`, { role: 'manager' })
      .expect(200);
  });
  const paused = (person: string) => ({
    enabled: false,
    paused: { reason: `${person} can no longer manage the rules of this project` },
  });

  it('when its person becomes a developer, leaves or is deactivated', async () => {
    const steps: (() => Promise<unknown>)[] = [
      () =>
        world.manager
          .put(`${world.base}/projects/MED/members/${second.id}`, { role: 'developer' })
          .expect(200),
      () => world.manager.delete(`${world.base}/projects/MED/members/${second.id}`).expect(204),
      () => world.admin.patch(`${world.base}/members/${second.id}`, { active: false }).expect(200),
    ];
    for (const step of steps) {
      await world.manager
        .put(`${world.base}/projects/MED/members/${second.id}`, { role: 'manager' })
        .expect(200);
      const [theirs, off, ours] = [
        await make({ enabled: true }, second),
        await make({}, second),
        await make({ enabled: true }),
      ];
      await step();
      expect(await find(theirs.id)).toMatchObject(paused('Member'));
      expect(await find(off.id)).toMatchObject({ enabled: false, paused: null });
      expect(await find(ours.id)).toMatchObject({ enabled: true, paused: null });
      // Another project manager turns it on, and it acts for them.
      const { version } = await find(theirs.id);
      const { body } = await world.manager
        .patch(`${world.base}/rules/${theirs.id}`, { version, enabled: true })
        .expect(200);
      expect(body).toMatchObject({ enabled: true, paused: null, actsFor: { name: 'Manager' } });
    }
  });

  it('when a workspace admin who made it is no longer one, unless they manage the project', async () => {
    const promote = (role: string) =>
      world.admin.patch(`${world.base}/members/${second.id}`, { role }).expect(200);
    await promote('admin');
    const rule = await make({ enabled: true }, second);
    await promote('member');
    expect(await find(rule.id)).toMatchObject({ enabled: true });
    await promote('admin');
    await world.manager.delete(`${world.base}/projects/MED/members/${second.id}`).expect(204);
    expect(await find(rule.id)).toMatchObject({ enabled: true });
    await promote('member');
    expect(await find(rule.id)).toMatchObject(paused('Member'));
  });

  it('when a status it uses is removed, which the board settings say first', async () => {
    const { choices } = await list();
    const [todo, , review, done] = choices.statuses;
    const uses = [
      { trigger: { kind: 'status', to: review!.id } },
      { conditions: [{ field: 'status', is: 'is_not', value: review!.id }] },
      { actions: [{ kind: 'status', statusId: review!.id }] },
    ];
    const using = [];
    for (const [n, fields] of uses.entries()) {
      using.push(await make({ name: `Uses ${n}`, enabled: true, ...fields }));
    }
    const other = await make({
      enabled: true,
      actions: [{ kind: 'status', statusId: done!.id }],
    });
    const path = `${world.base}/projects/MED/board-settings`;
    const { body } = await world.manager.get(path).expect(200);
    const board = body as {
      settingsVersion: number;
      statuses: { id: string; name: string; category: string; rules: string[] }[];
      columns: { id: string; name: string }[];
    };
    const names = ['Uses 0', 'Uses 1', 'Uses 2'];
    expect(board.statuses.map((status) => status.rules)).toEqual([[], [], names, ['A rule']]);
    const { body: drawing } = await world.manager
      .get(`${world.base}/projects/MED/workflow`)
      .expect(200);
    expect(drawing.statuses[2].rules).toEqual(names);

    await world.manager
      .put(path, {
        settingsVersion: board.settingsVersion,
        statuses: board.statuses
          .filter((status) => status.id !== review!.id)
          .map(({ id, name, category }) => ({ id, name, category })),
        columns: [],
        removed: [{ id: review!.id, moveTo: 0 }],
      })
      .expect(200);
    for (const { id } of using) {
      const rule = await find(id);
      expect(rule).toMatchObject({
        enabled: false,
        paused: { reason: 'a status it uses was removed' },
      });
      // It can be turned on only once it names one that is there.
      await world.manager
        .patch(`${world.base}/rules/${id}`, { version: rule.version, enabled: true })
        .expect(400);
      await world.manager
        .patch(`${world.base}/rules/${id}`, { version: rule.version, name: 'Renamed' })
        .expect(200);
    }
    expect(await find(other.id)).toMatchObject({ enabled: true });
    const fixed = await find(using[2]!.id);
    await world.manager
      .patch(`${world.base}/rules/${fixed.id}`, {
        version: fixed.version,
        enabled: true,
        actions: [{ kind: 'status', statusId: todo!.id }],
      })
      .expect(200);
  });
});

describe('the database', () => {
  beforeAll(() => undefined);
  it("doesn't let a rule be both paused and on", async () => {
    const { id } = await make({ enabled: true });
    await expect(
      asOwner(
        `update automation_rules set paused_reason = 'person', paused_at = now() where id = $1`,
        [id],
      ),
    ).rejects.toThrow(/automation_rules_on/);
  });
});
