import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { issue, projectActivity, ruleList, ruleRuns } from '../src/contract/index.js';
import { ruleJob, type RuleEvent } from '../src/services/automation/events.js';
import { forgetOldRuns } from '../src/services/automation/log.js';
import { limits, runRules } from '../src/services/automation/running.js';
import { WaitUntil } from '../src/services/jobs.js';
import { claudeOf } from './helpers/claude.js';
import { runJobs, waitingJobs } from './helpers/github.js';
import { asOwner, createWorld, type Person, type World } from './helpers/world.js';

/* What automation rules do. Making them is in rules.test.ts, and GitHub in automation-github.test.ts. */

type Issue = z.infer<typeof issue>;
let world: World;
let todo: string, doing: string, review: string, done: string;

beforeEach(async () => {
  world = await createWorld();
  const { body } = await world.manager.get(`${world.base}/projects/MED/rules`).expect(200);
  const all = (body as z.infer<typeof ruleList>).choices.statuses.map((status) => status.id);
  [todo, doing, review, done] = all as [string, string, string, string];
});

// The worker in tests/jobs.test.ts takes any job that isn't finished.
afterEach(() =>
  asOwner(`update jobs set finished_at = now() where workspace_id = $1 and finished_at is null`, [
    world.workspaceId,
  ]),
);

const rule = async (
  trigger: object,
  actions: object[],
  { by = world.manager, ...fields }: { by?: Person; [field: string]: unknown } = {},
) =>
  (
    await by
      .post(`${world.base}/projects/MED/rules`, {
        name: 'A rule',
        trigger,
        actions,
        enabled: true,
        ...fields,
      })
      .expect(201)
  ).body as { id: string; version: number };
const patchRule = (id: string, body: object, by = world.manager) =>
  by.patch(`${world.base}/rules/${id}`, body).expect(200);
const add = async (fields: object = {}, by = world.developer) =>
  (
    await by
      .post(`${world.base}/issues`, {
        project: 'MED',
        type: 'task',
        title: 'Secret title',
        ...fields,
      })
      .expect(201)
  ).body as Issue;
const read = async (key: string) =>
  (await world.manager.get(`${world.base}/issues/${key}`).expect(200)).body as Issue;
const change = async (key: string, fields: object, by = world.developer) => {
  const { version } = await read(key);
  return by.patch(`${world.base}/issues/${key}`, { version, ...fields }).expect(200);
};
const log = async (id: string) =>
  (
    (await world.manager.get(`${world.base}/rules/${id}/runs`).expect(200)).body as z.infer<
      typeof ruleRuns
    >
  ).runs;
const results = async (id: string) => (await log(id)).map((run) => [run.result, run.details]);
const ruleNow = async (id: string) =>
  (
    (await world.manager.get(`${world.base}/projects/MED/rules`).expect(200)).body as z.infer<
      typeof ruleList
    >
  ).rules.find((one) => one.id === id)!;
const to = (statusId: string) => ({ kind: 'status', statusId });
const says = (body: string) => ({ kind: 'comment', body });
const eventsWaiting = async () =>
  (await waitingJobs(world)).filter((job) => job.kind === ruleJob.name);
const events = async () => (await eventsWaiting()).map((job) => job.payload as RuleEvent);
const work = () => ({ workspaceId: world.workspaceId, id: crypto.randomUUID(), attempt: 1 });

describe('what starts a rule', () => {
  it('is written with the change, and only if a rule could match', async () => {
    const { key } = await add();
    await change(key, { statusId: doing });
    expect(await eventsWaiting()).toEqual([]);
    await rule({ kind: 'status', to: done }, [says('x')]);
    await change(key, { statusId: review });
    await change(key, { priority: 'high', title: 'New' });
    expect(await eventsWaiting()).toEqual([]);
    await change(key, { statusId: done });
    expect(await events()).toMatchObject([{ kind: 'status', from: review, to: done, step: 1 }]);
    // Ids and field names only.
    expect(JSON.stringify(await eventsWaiting())).not.toMatch(/Secret|New/);
  });

  it('is each kind of change', async () => {
    const epic = await add({ type: 'epic' });
    const sprint = await world.manager
      .post(`${world.base}/projects/MED/sprints`, { name: 'S1', endsOn: '2099-01-01' })
      .expect(201);
    const cases: [object, (key: string) => Promise<unknown>][] = [
      [{ kind: 'status', from: todo }, (key) => change(key, { statusId: doing })],
      [
        { kind: 'field', field: 'assignee' },
        (key) => change(key, { assigneeId: world.developer.id }),
      ],
      [{ kind: 'field', field: 'priority' }, (key) => change(key, { priority: 'low' })],
      [{ kind: 'field', field: 'points' }, (key) => change(key, { points: 3 })],
      [{ kind: 'field', field: 'estimate' }, (key) => change(key, { estimateMinutes: 60 })],
      [{ kind: 'field', field: 'due' }, (key) => change(key, { dueOn: '2027-01-31' })],
      [{ kind: 'field', field: 'labels' }, (key) => change(key, { labels: ['one'] })],
      [{ kind: 'field', field: 'sprint' }, (key) => change(key, { sprintId: sprint.body.id })],
      [{ kind: 'field', field: 'epic' }, (key) => change(key, { parent: epic.key })],
      [{ kind: 'field', field: 'type' }, (key) => change(key, { type: 'bug' })],
      [
        { kind: 'comment' },
        (key) =>
          world.viewer.post(`${world.base}/issues/${key}/comments`, { body: 'Hello' }).expect(201),
      ],
    ];
    for (const [trigger, act] of cases) {
      const { key } = await add();
      const { id, version } = await rule(trigger, [says('Seen')]);
      await act(key);
      await runJobs(world);
      expect(await results(id), JSON.stringify(trigger)).toEqual([['done', 'Added a comment']]);
      await patchRule(id, { version, enabled: false });
    }
    const { id } = await rule({ kind: 'created' }, [says('Welcome to {issue}')]);
    const { key } = await add();
    await runJobs(world);
    expect(await log(id)).toMatchObject([
      { result: 'done', issue: { key }, startedBy: 'Issue created' },
    ]);
    const { body } = await world.manager.get(`${world.base}/issues/${key}/activity`).expect(200);
    expect(JSON.stringify(body)).toContain(`Welcome to ${key}`);
  });

  it('is the last subtask to finish, on the issue it belongs to', async () => {
    const { id } = await rule({ kind: 'subtasks' }, [to(review)]);
    const { key } = await add();
    const one = await add({ type: 'subtask', parent: key });
    const two = await add({ type: 'subtask', parent: key });
    await change(one.key, { statusId: done });
    expect(await eventsWaiting()).toEqual([]);
    await change(two.key, { statusId: done });
    // Opened again before the rule had its turn.
    await change(one.key, { statusId: doing });
    await runJobs(world);
    expect(await results(id)).toEqual([['nothing', 'A subtask is unfinished again']]);
    await change(one.key, { statusId: done });
    await runJobs(world);
    expect((await read(key)).status.name).toBe('In review');
    expect((await log(id))[0]).toMatchObject({
      result: 'done',
      details: 'Moved to In review',
      startedBy: 'All subtasks finished',
      issue: { key },
    });
  });

  it("isn't what happened before the rule was turned on", async () => {
    const early = await rule({ kind: 'comment' }, [to(done)]);
    const { key } = await add();
    await world.developer.post(`${world.base}/issues/${key}/comments`, { body: 'x' }).expect(201);
    // Turned off and on again while the job waits, and a new rule beside it.
    const { body } = await patchRule(early.id, { version: 1, enabled: false });
    await patchRule(early.id, { version: body.version, enabled: true });
    const late = await rule({ kind: 'comment' }, [to(done)]);
    await runJobs(world);
    expect(await log(early.id)).toEqual([]);
    expect(await log(late.id)).toEqual([]);
    expect((await read(key)).status.name).toBe('To do');
  });

  it('is also a change by Claude, and the card then has no mark of Claude', async () => {
    const { id } = await rule({ kind: 'status', to: review }, [
      { kind: 'priority', priority: 'high' },
    ]);
    const { key } = await add();
    const claude = await claudeOf(world.developer, world);
    await claude.ok('update_issues', { keys: [key], changes: { status: 'In review' } });
    await runJobs(world);
    expect(await results(id)).toEqual([['done', 'Set priority to High']]);
    const { body } = await world.manager.get(`${world.base}/projects/MED/board`).expect(200);
    const cards = (body as { columns: { issues: { claude: unknown }[] }[] }).columns.flatMap(
      (column) => column.issues,
    );
    expect(cards).toMatchObject([{ claude: null }]);
  });

  it("isn't an administrator removing a status", async () => {
    const { id } = await rule({ kind: 'status', to: done }, [says('x')]);
    await add({ statusId: review });
    const path = `${world.base}/projects/MED/board-settings`;
    const { body } = await world.manager.get(path).expect(200);
    await world.manager
      .put(path, {
        settingsVersion: body.settingsVersion as number,
        statuses: (body.statuses as { id: string; name: string; category: string }[])
          .filter((status) => status.id !== review)
          .map((status) => ({ id: status.id, name: status.name, category: status.category })),
        columns: [],
        removed: [{ id: review, moveTo: 2 }],
      })
      .expect(200);
    await runJobs(world);
    expect(await log(id)).toEqual([]);
  });
});

describe('conditions', () => {
  it('look at the issue as it is when the rule runs, and the log says which was not true', async () => {
    const epic = await add({ type: 'epic' });
    const base = await add({
      type: 'bug',
      priority: 'urgent',
      labels: ['Orders'],
      parent: epic.key,
      assigneeId: world.developer.id,
    });
    const { choices } = (await world.manager.get(`${world.base}/projects/MED/rules`).expect(200))
      .body as z.infer<typeof ruleList>;
    const label = choices.labels[0]!.id;
    const other = world.manager.id;
    // Each is true, and the other way round it is not. Then the log gives the reason.
    const cases: [object, object, string][] = [
      [{ field: 'type', is: 'is', value: 'bug' }, { is: 'is_not' }, 'It is a bug'],
      [{ field: 'type', is: 'is_not', value: 'epic' }, { is: 'is' }, "It isn't an epic"],
      [{ field: 'status', is: 'is', value: todo }, { is: 'is_not' }, 'Its status is To do'],
      [
        { field: 'category', is: 'is_not', value: 'done' },
        { is: 'is' },
        "Its kind of status isn't Done",
      ],
      [
        { field: 'priority', is: 'is', value: 'urgent' },
        { value: 'low' },
        "Its priority isn't Low",
      ],
      [
        { field: 'assignee', is: 'is', value: world.developer.id },
        { value: other },
        "Its assignee isn't Manager",
      ],
      [
        { field: 'assignee', is: 'is_not', value: other },
        { is: 'is', value: null },
        'It has an assignee',
      ],
      [{ field: 'label', is: 'is', value: label }, { is: 'is_not' }, 'It has label “Orders”'],
      [{ field: 'label', is: 'is', value: label }, { value: null }, 'It has labels'],
      [{ field: 'epic', is: 'is', value: epic.id }, { is: 'is_not' }, `Its epic is ${epic.key}`],
      [{ field: 'epic', is: 'is', value: epic.id }, { value: null }, 'It is in an epic'],
      [
        { field: 'sprint', is: 'is_not', value: 'active' },
        { is: 'is' },
        "It isn't in the active sprint",
      ],
    ];
    for (const [condition, flipped, reason] of cases) {
      const yes = await rule({ kind: 'comment' }, [says('Yes')], { conditions: [condition] });
      const no = await rule({ kind: 'comment' }, [says('No')], {
        conditions: [condition, { ...condition, ...flipped }],
      });
      await world.viewer
        .post(`${world.base}/issues/${base.key}/comments`, { body: 'Go' })
        .expect(201);
      await runJobs(world);
      expect((await results(yes.id)).at(-1), JSON.stringify(condition)).toEqual([
        'done',
        'Added a comment',
      ]);
      expect((await results(no.id)).at(-1)).toEqual(['nothing', reason]);
      for (const { id } of [yes, no]) await world.manager.delete(`${world.base}/rules/${id}`);
    }
    const { id } = await rule({ kind: 'comment' }, [says('x')], {
      conditions: [{ field: 'priority', is: 'is', value: 'urgent' }],
    });
    await world.viewer.post(`${world.base}/issues/${base.key}/comments`, { body: 'Go' });
    await change(base.key, { priority: 'low' });
    await runJobs(world);
    expect(await results(id)).toEqual([['nothing', "Its priority isn't Urgent"]]);
  });

  it('give a subtask the epic and sprint of the issue it belongs to', async () => {
    const epic = await add({ type: 'epic' });
    const { body: sprint } = await world.manager
      .post(`${world.base}/projects/MED/sprints`, { name: 'S1', endsOn: '2099-01-01' })
      .expect(201);
    await world.manager.post(`${world.base}/sprints/${sprint.id}/start`).expect(200);
    const story = await add({ type: 'story', parent: epic.key, sprintId: sprint.id });
    const { id } = await rule({ kind: 'created' }, [says('x')], {
      conditions: [
        { field: 'epic', is: 'is', value: epic.id },
        { field: 'sprint', is: 'is', value: 'active' },
      ],
    });
    await add({ type: 'subtask', parent: story.key });
    await add();
    await runJobs(world);
    expect((await log(id)).map((run) => run.result).sort()).toEqual(['done', 'nothing']);
  });
});

describe('actions', () => {
  it('happen in order, in one step of history, for the person and by the rule', async () => {
    const { body: sprint } = await world.manager
      .post(`${world.base}/projects/MED/sprints`, { name: 'S1', endsOn: '2099-01-01' })
      .expect(201);
    await world.manager.post(`${world.base}/sprints/${sprint.id}/start`).expect(200);
    const { key } = await add({ labels: ['Old', 'New'], priority: 'low' });
    const { choices } = (await world.manager.get(`${world.base}/projects/MED/rules`).expect(200))
      .body as z.infer<typeof ruleList>;
    const labelled = (name: string) => choices.labels.find((one) => one.name === name)!.id;
    const { id } = await rule(
      { kind: 'field', field: 'points' },
      [
        to(review),
        { kind: 'assign', to: 'reporter' },
        { kind: 'remove_label', labelId: labelled('Old') },
        { kind: 'sprint', to: 'active' },
        says('Ready, {issue}'),
      ],
      { name: 'Pointed' },
    );
    await change(key, { points: 5 });
    await runJobs(world);
    expect(await read(key)).toMatchObject({
      status: { name: 'In review' },
      assignee: { name: 'Developer' },
      labels: ['New'],
      sprint: { name: 'S1' },
      lastChange: { by: { name: 'Manager' }, rule: { id, name: 'Pointed' }, throughClaude: false },
    });
    expect(await results(id)).toEqual([
      [
        'done',
        'Moved to In review, assigned Developer, removed label “Old”, moved to the active sprint and added a comment',
      ],
    ]);
    const rows = await asOwner<{ request_id: string; actor_id: string; field: string | null }>(
      `select request_id, actor_id, field from activity where automation_rule_id = $1`,
      [id],
    );
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((row) => row.request_id)).size).toBe(1);
    expect(new Set(rows.map((row) => row.actor_id))).toEqual(new Set([world.manager.id]));
    // The same again: everything is as asked, but a comment is always new. Without it, nothing is.
    const { version } = await ruleNow(id);
    await patchRule(id, { version, actions: [to(review), { kind: 'assign', to: 'reporter' }] });
    await change(key, { points: 8 });
    await runJobs(world);
    expect((await results(id))[0]).toEqual(['nothing', 'Everything was already as asked']);
  });

  it('happen all or not at all', async () => {
    const { id } = await rule({ kind: 'comment' }, [
      { kind: 'priority', priority: 'urgent' },
      { kind: 'sprint', to: 'active' },
    ]);
    const { key } = await add();
    await world.developer.post(`${world.base}/issues/${key}/comments`, { body: 'x' }).expect(201);
    await runJobs(world);
    expect(await results(id)).toEqual([['refused', 'There is no active sprint']]);
    const now = await read(key);
    expect(now).toMatchObject({ priority: 'medium', version: 1 });
    expect(await eventsWaiting()).toEqual([]);
  });

  it("can't get past the workflow", async () => {
    const path = `${world.base}/projects/MED/workflow`;
    const { body } = await world.manager.get(path).expect(200);
    await world.manager
      .put(path, {
        settingsVersion: body.settingsVersion as number,
        workflow: 'restricted',
        moves: [
          { fromStatusId: todo, toStatusId: doing },
          { fromStatusId: doing, toStatusId: done, requiredFields: ['points'] },
        ],
      })
      .expect(200);
    const { id } = await rule({ kind: 'comment' }, [to(done)]);
    const { key } = await add();
    const say = () =>
      world.developer.post(`${world.base}/issues/${key}/comments`, { body: 'x' }).expect(201);
    await say();
    await runJobs(world);
    expect((await results(id))[0]![0]).toBe('refused');
    expect((await results(id))[0]![1]).toMatch(/can't go from To do to Done/);
    await change(key, { statusId: doing });
    await say();
    await runJobs(world);
    expect((await results(id))[0]![1]).toMatch(/Before MED-1 can go to Done, set its story points/);
    expect((await read(key)).status.name).toBe('In progress');
    await change(key, { points: 1 });
    await say();
    await runJobs(world);
    expect((await results(id))[0]).toEqual(['done', 'Moved to Done']);
    expect((await ruleNow(id)).lastRun).toMatchObject({ result: 'done' });
  });

  it('leave archived issues and projects alone', async () => {
    const { id } = await rule({ kind: 'comment' }, [to(done)]);
    const { key } = await add();
    const say = (on: string) =>
      world.developer.post(`${world.base}/issues/${on}/comments`, { body: 'x' }).expect(201);
    await say(key);
    await world.manager.post(`${world.base}/issues/${key}/archive`).expect(200);
    await runJobs(world);
    const other = await add();
    await say(other.key);
    await world.manager.patch(`${world.base}/projects/MED`, { archived: true }).expect(200);
    await runJobs(world);
    expect(await results(id)).toEqual([
      ['nothing', 'It is archived'],
      ['nothing', 'It is archived'],
    ]);
  });
});

describe('the person a rule acts for', () => {
  const setRole = (role: string) =>
    world.manager
      .put(`${world.base}/projects/MED/members/${world.member.id}`, { role })
      .expect(200);

  it.each(['developer', 'viewer'])('stops it by becoming a %s, whoever starts it', async (role) => {
    await setRole('manager');
    const { id } = await rule({ kind: 'comment' }, [to(done)], { by: world.member });
    const { key } = await add();
    await world.manager.post(`${world.base}/issues/${key}/comments`, { body: 'x' }).expect(201);
    await setRole(role);
    await runJobs(world);
    expect((await read(key)).status.name).toBe('To do');
    expect(await ruleNow(id)).toMatchObject({ enabled: false, paused: expect.anything() });
  });

  it('is asked again at the moment it runs, even if nothing paused it', async () => {
    await setRole('manager');
    const { id } = await rule({ kind: 'comment' }, [to(done)], { by: world.member });
    const { key } = await add();
    await world.manager.post(`${world.base}/issues/${key}/comments`, { body: 'x' }).expect(201);
    // Behind Kaj's back.
    await asOwner(`update project_members set role = 'viewer' where user_id = $1`, [
      world.member.id,
    ]);
    await runJobs(world);
    expect((await read(key)).status.name).toBe('To do');
    expect(await results(id)).toEqual([
      ['refused', 'The person it acts for can no longer manage rules here'],
    ]);
    expect(await ruleNow(id)).toMatchObject({
      enabled: false,
      paused: { reason: 'Member can no longer manage the rules of this project' },
    });
  });

  it("isn't someone who can only be named by editing", async () => {
    const { id } = await rule({ kind: 'comment' }, [to(done)]);
    const answer = await world.manager.patch(`${world.base}/rules/${id}`, {
      version: 1,
      actsFor: world.admin.id,
      name: 'Mine',
    });
    expect(answer.body).toMatchObject({ name: 'Mine', actsFor: { id: world.manager.id } });
  });
});

describe('chains', () => {
  it('of two rules that undo each other stop by themselves, and the log says why', async () => {
    const forth = await rule({ kind: 'status', to: doing }, [to(todo)], { name: 'Forth' });
    const back = await rule({ kind: 'status', to: todo }, [to(doing)], { name: 'Back' });
    const { key } = await add();
    await change(key, { statusId: doing });
    await runJobs(world);
    expect(await log(forth.id)).toMatchObject([
      {
        result: 'stopped',
        details: 'It had already changed this issue in the same chain of rules',
        startedBy: 'Rule “Back”',
      },
      { result: 'done', details: 'Moved to To do', startedBy: 'Status changed' },
    ]);
    expect(await log(back.id)).toMatchObject([{ result: 'done', startedBy: 'Rule “Forth”' }]);
    expect((await read(key)).status.name).toBe('In progress');
    // The next change by a person starts a new chain.
    await change(key, { statusId: review });
    await change(key, { statusId: doing });
    await runJobs(world);
    expect((await log(forth.id)).filter((run) => run.result === 'done')).toHaveLength(2);
  });

  it('end after 5 steps', async () => {
    const fields: [string, object][] = [
      ['priority', { kind: 'priority', priority: 'urgent' }],
      ['assignee', { kind: 'assign', to: 'reporter' }],
    ];
    const { body: sprint } = await world.manager
      .post(`${world.base}/projects/MED/sprints`, { name: 'S1', endsOn: '2099-01-01' })
      .expect(201);
    await world.manager.post(`${world.base}/sprints/${sprint.id}/start`).expect(200);
    const steps = [
      await rule({ kind: 'comment' }, [fields[0]![1]]),
      await rule({ kind: 'field', field: 'priority' }, [fields[1]![1]]),
      await rule({ kind: 'field', field: 'assignee' }, [{ kind: 'sprint', to: 'active' }]),
      await rule({ kind: 'field', field: 'sprint' }, [to(doing)]),
      await rule({ kind: 'status', to: doing }, [to(review)]),
      await rule({ kind: 'status', to: review }, [to(done)]),
    ];
    const { key } = await add();
    await world.viewer.post(`${world.base}/issues/${key}/comments`, { body: 'Go' }).expect(201);
    await runJobs(world);
    const all = await Promise.all(steps.map(({ id }) => results(id)));
    expect(all.map(([run]) => run![0])).toEqual([...Array(5).fill('done'), 'stopped']);
    expect(all[5]![0]![1]).toBe('5 rules had started each other, which is the limit');
    expect((await read(key)).status.name).toBe('In review');
  });

  it("don't mix issues: a rule can run on each of them", async () => {
    const { id } = await rule({ kind: 'subtasks' }, [to(done)]);
    const parent = await add();
    const child = await add({ type: 'subtask', parent: parent.key });
    await rule({ kind: 'comment' }, [to(done)]);
    await world.developer
      .post(`${world.base}/issues/${child.key}/comments`, { body: 'x' })
      .expect(201);
    await runJobs(world);
    expect(await log(id)).toMatchObject([{ issue: { key: parent.key }, result: 'done' }]);
    expect((await read(parent.key)).status.name).toBe('Done');
  });
});

describe('limits', () => {
  it('pause a rule after 10 refusals in a row, and one success starts the count again', async () => {
    const { id } = await rule({ kind: 'comment' }, [{ kind: 'sprint', to: 'active' }]);
    const epic = await add({ type: 'epic' });
    const { key } = await add();
    const say = async (on: string) => {
      await world.viewer.post(`${world.base}/issues/${on}/comments`, { body: 'x' }).expect(201);
      await runJobs(world);
    };
    for (let n = 0; n < 9; n += 1) await say(key);
    const { body: sprint } = await world.manager
      .post(`${world.base}/projects/MED/sprints`, { name: 'S1', endsOn: '2099-01-01' })
      .expect(201);
    await world.manager.post(`${world.base}/sprints/${sprint.id}/start`).expect(200);
    await say(key);
    expect((await results(id))[0]![0]).toBe('done');
    // An epic can't be in a sprint.
    for (let n = 0; n < 9; n += 1) await say(epic.key);
    expect(await ruleNow(id)).toMatchObject({ enabled: true });
    await say(epic.key);
    expect(await ruleNow(id)).toMatchObject({
      enabled: false,
      paused: { reason: 'it was refused 10 times in a row' },
    });
    const { version } = await ruleNow(id);
    await patchRule(id, { version, enabled: true });
    await say(epic.key);
    expect(await ruleNow(id)).toMatchObject({ enabled: true });
  }, 30_000);

  it('let the 1,001st run of an hour wait, and lose none', async () => {
    const { id } = await rule({ kind: 'comment' }, [to(done)]);
    const { key, id: issueId } = await add();
    await asOwner(
      `insert into automation_runs
         (workspace_id, rule_id, issue_id, event_id, chain_id, step, result, details, created_at)
       select $1, $2, $3, gen_random_uuid(), gen_random_uuid(), 1, 'nothing',
         '{"start":{"kind":"comment"},"why":"already"}', now() - interval '50 minutes'
       from generate_series(1, $4)`,
      [world.workspaceId, id, issueId, limits.runsEachHour],
    );
    await world.developer.post(`${world.base}/issues/${key}/comments`, { body: 'x' }).expect(201);
    const [event] = await events();
    const waited = await runRules(work(), event!).catch((error: unknown) => error);
    expect(waited).toBeInstanceOf(WaitUntil);
    const minutes = ((waited as WaitUntil).time.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(9);
    expect(minutes).toBeLessThan(11);
    expect((await read(key)).status.name).toBe('To do');
    // Another workspace isn't held up. Then the hour passes.
    await asOwner(
      `update automation_runs set created_at = created_at - interval '11 minutes' where rule_id = $1`,
      [id],
    );
    await runJobs(world);
    expect((await read(key)).status.name).toBe('Done');
  });
});

describe('a job that runs again', () => {
  const start = async () => {
    const { id } = await rule({ kind: 'comment' }, [says('Once'), to(done)]);
    const { key } = await add();
    await world.developer.post(`${world.base}/issues/${key}/comments`, { body: 'x' }).expect(201);
    const [event] = await events();
    return { id, key, event: event! };
  };
  const written = async (key: string) =>
    (
      await asOwner(
        `select 1 from comments c join issues i on i.id = c.issue_id
         where c.body = 'Once' and c.workspace_id = $1 and i.number = $2`,
        [world.workspaceId, Number(key.split('-')[1])],
      )
    ).length;

  it('does nothing the second time, also when both run at once', async () => {
    const { id, key, event } = await start();
    await Promise.all([1, 2, 3].map(() => runRules(work(), event)));
    await runJobs(world);
    expect(await written(key)).toBe(1);
    expect(await log(id)).toHaveLength(1);
  });

  it('starts from nothing if the server stopped halfway', async () => {
    const { id, key, event } = await start();
    const good = JSON.stringify([says('Once'), to(done)]);
    // An action that breaks after the comment was written, as a stopped server would.
    await asOwner(`update automation_rules set actions = $2 where id = $1`, [
      id,
      JSON.stringify([says('Once'), { kind: 'assign', to: 'not an id' }]),
    ]);
    await expect(runRules(work(), event)).rejects.toThrow();
    expect(await written(key)).toBe(0);
    await asOwner(`update automation_rules set actions = $2 where id = $1`, [id, good]);
    expect(await log(id)).toEqual([]);
    await runJobs(world);
    expect(await written(key)).toBe(1);
    expect(await results(id)).toEqual([['done', 'Added a comment and moved to Done']]);
  });

  it('gives the other rules their turn when one breaks', async () => {
    const broken = await rule({ kind: 'comment' }, [to(done)]);
    const fine = await rule({ kind: 'comment' }, [{ kind: 'priority', priority: 'high' }]);
    await asOwner(
      `update automation_rules set actions = '[{"kind":"assign","to":"x"}]' where id = $1`,
      [broken.id],
    );
    const { key } = await add();
    await world.developer.post(`${world.base}/issues/${key}/comments`, { body: 'x' }).expect(201);
    const [event] = await events();
    await expect(runRules(work(), event!)).rejects.toThrow();
    expect(await results(fine.id)).toEqual([['done', 'Set priority to High']]);
  });
});

describe('several rules for one event', () => {
  it('run in the order of the list', async () => {
    const first = await rule({ kind: 'comment' }, [to(doing)]);
    const second = await rule({ kind: 'comment' }, [to(review)]);
    const { key } = await add();
    const say = async () => {
      await world.viewer.post(`${world.base}/issues/${key}/comments`, { body: 'x' }).expect(201);
      await runJobs(world);
    };
    await say();
    expect((await read(key)).status.name).toBe('In review');
    await world.manager
      .put(`${world.base}/projects/MED/rules/order`, { rules: [second.id, first.id] })
      .expect(200);
    await say();
    expect((await read(key)).status.name).toBe('In progress');
  });
});

describe('other places', () => {
  it("are never reached: a rule doesn't hear of another project or workspace", async () => {
    await world.manager.post(`${world.base}/projects`, { name: 'Other', key: 'RID' }).expect(201);
    const other = await createWorld();
    const { id } = await rule({ kind: 'created' }, [says('x')]);
    await add({ project: 'RID' }, world.manager);
    await other.developer
      .post(`${other.base}/issues`, { project: 'MED', type: 'task', title: 'Theirs' })
      .expect(201);
    expect(await eventsWaiting()).toEqual([]);
    expect(await waitingJobs(other)).toEqual([]);
    // An event of another workspace, or of another project, finds nothing here.
    const [theirs] = await asOwner<{ id: string }>(
      `select id from issues where workspace_id = $1`,
      [other.workspaceId],
    );
    const event = {
      event: crypto.randomUUID(),
      issue: theirs!.id,
      kind: 'created' as const,
      chain: crypto.randomUUID(),
      step: 1,
      at: Date.now(),
    };
    await runRules(work(), event);
    expect(await log(id)).toEqual([]);
  });
});

describe('history', () => {
  it('names the rule and the person, and can be filtered', async () => {
    const { id } = await rule({ kind: 'comment' }, [to(done), says('By rule')], {
      name: 'Talk ends',
    });
    const { key } = await add();
    await world.developer
      .post(`${world.base}/issues/${key}/comments`, { body: 'Mine' })
      .expect(201);
    await runJobs(world);
    const changes = async (by: string, person = world.developer) =>
      (
        (await person.get(`${world.base}/projects/MED/activity?by=${by}`).expect(200))
          .body as z.infer<typeof projectActivity>
      ).changes;
    expect(await changes('rule')).toMatchObject([
      { by: { name: 'Manager' }, rule: { id, name: 'Talk ends' }, throughClaude: false },
      { rule: { id } },
    ]);
    expect((await changes('people')).every((change) => change.rule === null)).toBe(true);
    // A viewer learns that a rule did it, but not which.
    const seen = await changes('everyone', world.viewer);
    expect(seen.filter((change) => change.rule)).toMatchObject([
      { rule: { id: null, name: null } },
      { rule: { id: null, name: null } },
    ]);
    expect(JSON.stringify(seen)).not.toContain('Talk ends');
    const entries = async (person: Person) =>
      (await person.get(`${world.base}/issues/${key}/activity`).expect(200)).body as {
        entries: { kind: string; body?: string; rule: object | null }[];
      };
    const written = (await entries(world.developer)).entries.filter(
      (one) => one.kind === 'comment',
    );
    expect(written).toMatchObject([
      { body: 'By rule', rule: { name: 'Talk ends' } },
      { body: 'Mine', rule: null },
    ]);
    expect(JSON.stringify(await entries(world.viewer))).not.toContain('Talk ends');

    const claude = await claudeOf(world.developer, world);
    const found = await claude.ok('list_activity', { via: 'rule', issue: key });
    expect(found.changes).toMatchObject([
      { by: "Rule 'Talk ends', for Manager" },
      { by: "Rule 'Talk ends', for Manager" },
    ]);
    const shown = await claude.ok('get_issue', { key, include_history: true });
    expect(shown.last_change.by).toBe("Rule 'Talk ends', for Manager");
    const web = await claude.ok('list_activity', { via: 'web', issue: key });
    expect(JSON.stringify(web)).not.toContain('Talk ends');
  });

  it("holds no title or comment in a job, a run or a rule's own rows", async () => {
    await rule({ kind: 'created' }, [says('Hidden words'), { kind: 'sprint', to: 'active' }]);
    await rule({ kind: 'created' }, [says('Hidden words')]);
    await add();
    await runJobs(world);
    const rows = await asOwner(
      `select payload::text as t from jobs where workspace_id = $1
       union all select details::text from automation_runs where workspace_id = $1
       union all select coalesce(new_value::text, '') from activity
         where workspace_id = $1 and action like 'rule.%'`,
      [world.workspaceId],
    );
    expect(rows.length).toBeGreaterThan(4);
    expect(JSON.stringify(rows)).not.toMatch(/Secret|Hidden/);
  });
});

it('the log forgets after 90 days, and history does not', async () => {
  const { id } = await rule({ kind: 'created' }, [says('x')]);
  await add();
  await add();
  await runJobs(world);
  const [old] = await log(id);
  await asOwner(
    `update automation_runs set created_at = now() - interval '91 days' where id = $1`,
    [old!.id],
  );
  expect(await forgetOldRuns()).toBeGreaterThanOrEqual(1);
  expect(await log(id)).toHaveLength(1);
  const rows = await asOwner(`select 1 from activity where automation_rule_id = $1`, [id]);
  expect(rows).toHaveLength(2);
});
