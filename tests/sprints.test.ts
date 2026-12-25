import { beforeEach, describe, expect, it } from 'vitest';
import { fillAllDays } from '../src/services/sprint-days.js';
import { asOwner, createWorld, type Person, type World } from './helpers/world.js';

let world: World;
let statuses: Record<string, string>;
beforeEach(async () => {
  world = await createWorld();
  const { body } = await world.manager.get(`${world.base}/projects/MED`).expect(200);
  statuses = Object.fromEntries(
    (body.statuses as { id: string; name: string }[]).map((status) => [status.name, status.id]),
  );
});

const issueAt = (key: string) => `${world.base}/issues/${key}`;
const create = async (fields: object = {}) =>
  (
    await world.developer
      .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'A task', ...fields })
      .expect(201)
  ).body;
/** Changes an issue, whatever its version is now. */
const change = async (key: string, fields: object) => {
  const { body } = await world.developer.get(issueAt(key)).expect(200);
  return world.developer.patch(issueAt(key), { version: body.version, ...fields });
};
const plan = async (name: string, fields: object = {}) =>
  (
    await world.manager
      .post(`${world.base}/projects/MED/sprints`, { name, endsOn: '2099-01-01', ...fields })
      .expect(201)
  ).body;
const start = (id: string, body: object = {}, person: Person = world.manager) =>
  person.post(`${world.base}/sprints/${id}/start`, body);
const complete = (id: string, moveUnfinishedTo = 'backlog') =>
  world.manager.post(`${world.base}/sprints/${id}/complete`, { moveUnfinishedTo });
const running = async (name = 'Sprint 1') => {
  const sprint = await plan(name);
  await start(sprint.id).expect(200);
  return sprint;
};
const days = (sprintId: string) =>
  asOwner<{ day: string; total: number; done: number }>(
    `select day::text, points_total as total, points_done as done
     from sprint_days where sprint_id = $1 order by day`,
    [sprintId],
  );
const history = async (key: string) =>
  (await world.viewer.get(`${issueAt(key)}/activity?show=history`)).body.entries;

describe('planning a sprint', () => {
  it('has a unique name, dates in order, and no name that means something else', async () => {
    const path = `${world.base}/projects/MED/sprints`;
    const sprint = await plan('Sprint 1', { goal: 'Ship refunds', startsOn: '2027-01-01' });
    expect(sprint).toMatchObject({
      name: 'Sprint 1',
      goal: 'Ship refunds',
      state: 'planned',
      startsOn: '2027-01-01',
      endsOn: '2099-01-01',
      daysLeft: null,
      points: { total: 0, done: 0 },
    });
    expect((await world.manager.post(path, { name: 'sprint 1' })).status).toBe(409);
    expect((await world.manager.post(path, { name: 'Current' })).status).toBe(400);
    const backwards = { name: 'X', startsOn: '2027-01-02', endsOn: '2027-01-01' };
    expect((await world.manager.post(path, backwards)).body.error.details.fields).toHaveProperty(
      'endsOn',
    );
    const other = await plan('Sprint 2');
    const renamed = await world.manager.patch(`${world.base}/sprints/${other.id}`, {
      name: 'SPRINT 1',
    });
    expect(renamed.status).toBe(409);
  });

  it('keeps each change in history, once, and only what changed', async () => {
    const { id } = await plan('Sprint 1');
    const path = `${world.base}/sprints/${id}`;
    await world.manager.patch(path, { name: 'Sprint A', endsOn: '2099-01-01' }).expect(200);
    await world.manager.patch(path, { name: 'Sprint A' }).expect(200);
    const { body } = await world.viewer.get(`${world.base}/projects/MED/activity`).expect(200);
    const made = body.changes.filter((c: { action: string }) => c.action.startsWith('sprint.'));
    expect(made).toMatchObject([
      {
        action: 'sprint.updated',
        field: 'name',
        newValue: { name: 'Sprint A', value: 'Sprint A' },
      },
      { action: 'sprint.created', newValue: { name: 'Sprint 1' } },
    ]);
  });
});

describe('starting a sprint', () => {
  it('lets only one of two starts at once succeed', async () => {
    const [one, two] = [await plan('One'), await plan('Two')];
    const answers = await Promise.all([start(one.id), start(two.id), start(one.id)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409, 409]);
    const { body } = await world.viewer.get(`${world.base}/projects/MED/sprints`);
    expect(body.filter((s: { state: string }) => s.state === 'active')).toHaveLength(1);
  });

  it('has one active sprint even if the services were passed by', async () => {
    await running('One');
    const two = await plan('Two', { startsOn: '2027-01-01' });
    await expect(
      asOwner(`update sprints set state = 'active' where id = $1`, [two.id]),
    ).rejects.toThrow(/sprints_one_active/);
  });

  it('starts today unless told otherwise, and needs an end date', async () => {
    const path = `${world.base}/projects/MED/sprints`;
    const { body } = await world.manager.post(path, { name: 'No dates' }).expect(201);
    const refused = await start(body.id);
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe('Choose an end date for No dates');
    const started = await start(body.id, { endsOn: '2099-01-01' }).expect(200);
    const [{ today }] = (await asOwner<{ today: string }>(
      `select ((now() at time zone 'UTC')::date)::text as today`,
    )) as [{ today: string }];
    expect(started.body).toMatchObject({ state: 'active', startsOn: today });
    expect(started.body.daysLeft).toBeGreaterThan(20_000);
    const cleared = await world.manager.patch(`${world.base}/sprints/${body.id}`, { endsOn: null });
    expect(cleared.status).toBe(400);
  });
});

describe('completing a sprint', () => {
  it('moves unfinished issues to a planned sprint, and keeps finished ones', async () => {
    const sprint = await running();
    const next = await plan('Sprint 2');
    const done = await create({ sprintId: sprint.id, statusId: statuses.Done, points: 3 });
    const open = await create({ sprintId: sprint.id, statusId: statuses['In review'], points: 5 });
    const step = await create({ type: 'subtask', parent: open.key, points: 13 });
    expect(step.sprint).toMatchObject({ name: 'Sprint 1' });

    const { body } = await complete(sprint.id, next.id).expect(200);
    expect(body).toMatchObject({ finished: 1, moved: 1, movedTo: { name: 'Sprint 2' } });
    // What it held when it ended, though the open issue has left.
    expect(body.sprint).toMatchObject({
      state: 'completed',
      issues: 1,
      points: { total: 8, done: 3 },
    });
    const sprintOf = async (key: string) =>
      (await world.viewer.get(issueAt(key))).body.sprint?.name;
    expect(await sprintOf(done.key)).toBe('Sprint 1');
    expect(await sprintOf(open.key)).toBe('Sprint 2');
    expect(await sprintOf(step.key)).toBe('Sprint 2');
    expect((await history(open.key))[0]).toMatchObject({
      field: 'sprint',
      oldValue: { name: 'Sprint 1' },
      newValue: { name: 'Sprint 2' },
    });
    const { version } = (await world.viewer.get(issueAt(open.key))).body;
    expect(version).toBe(open.version + 1);
  });

  it('needs a decision, and only accepts the backlog or a planned sprint of the project', async () => {
    const sprint = await running();
    const path = `${world.base}/sprints/${sprint.id}/complete`;
    await world.manager.post(path, {}).expect(400);
    await complete(sprint.id, sprint.id).expect(400);
    await complete(sprint.id, '00000000-0000-4000-8000-000000000000').expect(400);
    const issue = await create({ sprintId: sprint.id });
    await complete(sprint.id).expect(200);
    expect((await world.viewer.get(issueAt(issue.key))).body.sprint).toBeNull();
    await complete(sprint.id).expect(409);
    await start(sprint.id).expect(409);
    await world.manager.patch(`${world.base}/sprints/${sprint.id}`, { name: 'X' }).expect(409);
    expect((await change(issue.key, { sprintId: sprint.id })).status).toBe(400);
  });

  it('never leaves an open issue in it: reopened or restored ones go to the backlog', async () => {
    const sprint = await running();
    const done = await create({ sprintId: sprint.id, statusId: statuses.Done });
    const archived = await create({ sprintId: sprint.id });
    await world.developer.post(`${issueAt(archived.key)}/archive`).expect(200);
    await complete(sprint.id).expect(200);

    const reopened = await change(done.key, { statusId: statuses['To do'] });
    expect(reopened.body.sprint).toBeNull();
    const restored = await world.developer.post(`${issueAt(archived.key)}/restore`).expect(200);
    expect(restored.body.sprint).toBeNull();
    const { body } = await world.viewer.get(`${world.base}/projects/MED/backlog`);
    expect(body.backlog.rows.map((row: { key: string }) => row.key).sort()).toEqual(
      [done.key, archived.key].sort(),
    );
  });
});

describe('what is in a sprint', () => {
  it('leaves out the points of subtasks and epics', async () => {
    const sprint = await running();
    const epic = await create({ type: 'epic', points: 100 });
    const story = await create({
      type: 'story',
      parent: epic.key,
      sprintId: sprint.id,
      points: 5,
    });
    await create({ type: 'subtask', parent: story.key, points: 50, statusId: statuses.Done });
    await create({ sprintId: sprint.id, points: 2, statusId: statuses.Done });
    const { body } = await world.viewer.get(`${world.base}/projects/MED/sprints`);
    expect(body[0]).toMatchObject({ issues: 2, points: { total: 7, done: 2 } });
    expect(await days(sprint.id)).toMatchObject([{ total: 7, done: 2 }]);
  });

  it('refuses epics and subtasks, and follows the type of an issue', async () => {
    const sprint = await running();
    const path = `${world.base}/issues`;
    const epic = { project: 'MED', type: 'epic', title: 'E', sprintId: sprint.id };
    expect((await world.developer.post(path, epic)).status).toBe(400);
    const parent = await create({ sprintId: sprint.id });
    const step = await create({ type: 'subtask', parent: parent.key });
    expect((await change(step.key, { sprintId: null })).status).toBe(400);
    const freed = await change(step.key, { type: 'task', parent: null });
    expect(freed.body.sprint).toMatchObject({ name: 'Sprint 1' });
    const grown = await change(step.key, { type: 'epic' });
    expect(grown.body.sprint).toBeNull();
    expect((await history(step.key)).map((e: { field: string }) => e.field)).toContain('sprint');
  });

  it('can’t come from another project', async () => {
    await world.manager.post(`${world.base}/projects`, { name: 'Other', key: 'OTH' }).expect(201);
    const { body } = await world.manager
      .post(`${world.base}/projects/OTH/sprints`, { name: 'Theirs' })
      .expect(201);
    const issue = await create();
    expect((await change(issue.key, { sprintId: body.id })).status).toBe(400);
  });

  it('moves and orders in one step', async () => {
    const sprint = await plan('Sprint 1');
    const [a, b] = [await create({ sprintId: sprint.id }), await create()];
    const moved = await world.developer
      .post(`${issueAt(b.key)}/move`, { version: 1, sprintId: sprint.id, before: a.key })
      .expect(200);
    expect(moved.body).toMatchObject({ version: 2, sprint: { name: 'Sprint 1' } });
    const { body } = await world.viewer.get(`${world.base}/projects/MED/backlog`);
    expect(body.sprints[0].rows.map((row: { key: string }) => row.key)).toEqual([b.key, a.key]);
    await world.developer.post(`${issueAt(b.key)}/move`, { version: 2 }).expect(400);
  });
});

describe('the board', () => {
  const keys = async (query = '') => {
    const { body } = await world.viewer.get(`${world.base}/projects/MED/board${query}`).expect(200);
    return body.columns.flatMap((c: { issues: { key: string }[] }) => c.issues.map((i) => i.key));
  };
  it('shows the active sprint, or every open issue without one', async () => {
    const outside = await create();
    const sprint = await plan('Sprint 1');
    const epic = await create({ type: 'epic' });
    const done = await create({
      sprintId: sprint.id,
      statusId: statuses.Done,
      parent: epic.key,
    });
    const step = await create({ type: 'subtask', parent: done.key });
    await asOwner(`update issues set completed_at = now() - interval '20 days' where id = $1`, [
      done.id,
    ]);
    expect(await keys()).toEqual([outside.key]);
    await start(sprint.id).expect(200);
    // However long ago it was finished.
    expect(await keys()).toEqual([done.key]);
    expect((await keys('?types=epic,subtask')).sort()).toEqual([epic.key, step.key].sort());
  });
});

describe('the daily figures', () => {
  it('match a sprint added up by hand', async () => {
    const sprint = await running();
    /**
     * Pretends that everything so far happened a day earlier. Moved far away and back, because one
     * row can land on the day another still holds, and (sprint_id, day) is unique.
     */
    const nextDay = async () => {
      await asOwner(`update sprint_days set day = day - 10000 where sprint_id = $1`, [sprint.id]);
      await asOwner(`update sprint_days set day = day + 9999 where sprint_id = $1`, [sprint.id]);
    };
    // Day 1: 5 + 3 planned.
    const a = await create({ sprintId: sprint.id, points: 5 });
    const b = await create({ sprintId: sprint.id, points: 3 });
    await create({ points: 99 });
    await nextDay();
    // Day 2: a is done, and c joins with 2.
    await change(a.key, { statusId: statuses.Done });
    const c = await create({ points: 2 });
    await change(c.key, { sprintId: sprint.id });
    await nextDay();
    // Day 3: nothing happens.
    await fillAllDays();
    await nextDay();
    // Day 4: b grows to 8, c is archived.
    await change(b.key, { points: 8 });
    await world.developer.post(`${issueAt(c.key)}/archive`).expect(200);
    await nextDay();
    // Day 5: b is done and then reopened, c is back.
    await change(b.key, { statusId: statuses.Done });
    await change(b.key, { statusId: statuses['In progress'] });
    await world.developer.post(`${issueAt(c.key)}/restore`).expect(200);
    await complete(sprint.id).expect(200);
    // After the end, nothing changes the record.
    await change(a.key, { points: 1 });
    await fillAllDays();

    const rows = await days(sprint.id);
    expect(rows.map(({ total, done }) => [total, done])).toEqual([
      [8, 0],
      [10, 5],
      [10, 5],
      [13, 5],
      [15, 5],
    ]);
    const { body } = await world.viewer.get(`${world.base}/projects/MED/sprints`);
    expect(body[0].points).toEqual({ total: 15, done: 5 });
  });

  it('fill the days when nothing changed, before a change writes today', async () => {
    const sprint = await running();
    const issue = await create({ sprintId: sprint.id, points: 4 });
    await asOwner(`update sprint_days set day = day - 3 where sprint_id = $1`, [sprint.id]);
    await change(issue.key, { points: 6 });
    expect((await days(sprint.id)).map((row) => row.total)).toEqual([4, 4, 4, 6]);
    await Promise.all([fillAllDays(), fillAllDays()]);
    expect(await days(sprint.id)).toHaveLength(4);
  });

  it('change day at midnight in the workspace, not in UTC', async () => {
    // Fourteen hours ahead of UTC and eleven behind: their dates always differ.
    const dates = [];
    for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const own = (world = await createWorld());
      await asOwner(`update workspaces set time_zone = $2 where id = $1`, [own.workspaceId, zone]);
      const sprint = await running();
      const [row] = await asOwner<{ today: string }>(
        `select ((now() at time zone $1)::date)::text as today`,
        [zone],
      );
      expect((await days(sprint.id))[0]!.day).toBe(row!.today);
      dates.push(row!.today);
    }
    expect(dates[0]).not.toBe(dates[1]);
  });
});
