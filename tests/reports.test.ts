import { beforeAll, describe, expect, it } from 'vitest';
import { asOwner, createWorld, type Person, type World } from './helpers/world.js';

/*
 * One sprint, added up by hand. It runs for ten days, from 14 to 24 December, and today is the 20th.
 *
 *   Issue   Who        Points  Status       Estimate  Logged
 *   MED-2   Developer    5     Done          10 h      9 h   (Developer 6, Manager 3)
 *   MED-3   Developer    3     In progress    4 h      6 h   (4 of its own, 2 on its subtask)
 *   MED-4   Manager      8     To do         16 h      0 h
 *   MED-5   nobody       1     In review      none     1.5 h (Manager, today)   added on the 18th
 *   MED-6   Manager      2     archived       8 h      5 h   left out
 *   MED-8   Developer   13     not in the sprint       2 h   left out
 *   MED-7 is a subtask of MED-3, and MED-1 is the epic of MED-2 and MED-3.
 *
 *   Points: 17 in all, 5 done, 12 left. 16 planned on the first day.
 *   Plan on day 6 of 10: 16 x 4/10 = 6.4, so 6. Behind by 12 - 6 = 6.
 *   Time: 9 + 6 + 0 + 1.5 = 16.5 h of 10 + 4 + 16 = 30 h. Only MED-3 is over, by 2 h.
 */
const today = '2026-12-20';
let world: World;
let sprintId: string;
let finished: string[];

const h = (hours: number) => hours * 60;
const read = async (person: Person, sprint: string, query = '') =>
  (await person.get(`${world.base}/projects/MED/reports/${sprint}${query}`).expect(200)).body;

async function addDays(id: string, days: [day: string, total: number, done: number][]) {
  for (const [day, total, done] of days) {
    await asOwner(
      `insert into sprint_days (workspace_id, sprint_id, day, points_total, points_done)
       values ($1, $2, $3, $4, $5)`,
      [world.workspaceId, id, day, total, done],
    );
  }
}

beforeAll(async () => {
  world = await createWorld();
  const { base, manager, developer } = world;
  const { statuses } = (await manager.get(`${base}/projects/MED`)).body;
  const status = (name: string) =>
    statuses.find((item: { name: string }) => item.name === name).id as string;
  const make = async (fields: object) =>
    manager.post(`${base}/issues`, { project: 'MED', type: 'task', title: 'T', ...fields });

  // Five completed sprints, so the oldest falls outside the average.
  finished = [];
  for (const [index, days] of (
    [
      [10, 9],
      [24, 21],
      [26, 24],
      [25, 19],
      [27, 26],
    ] as const
  ).entries()) {
    const { body } = await manager.post(`${base}/projects/MED/sprints`, {
      name: `Sprint ${index + 1}`,
    });
    finished.push(body.id);
    await asOwner(
      `update sprints set state = 'completed', starts_on = $2, ends_on = $3, completed_at = $3::date where id = $1`,
      [body.id, `2026-0${index + 1}-01`, `2026-0${index + 1}-14`],
    );
    await addDays(body.id, [
      [`2026-0${index + 1}-01`, days[0], 0],
      // Work was added and taken out later. Planned is what it started with.
      [`2026-0${index + 1}-14`, days[0] + 5, days[1]],
    ]);
  }

  sprintId = (await manager.post(`${base}/projects/MED/sprints`, { name: 'Sprint 6' })).body.id;
  const theirs = { sprintId, assigneeId: developer.id };
  await make({ type: 'epic', title: 'Payments' });
  await make({
    ...theirs,
    parent: 'MED-1',
    points: 5,
    statusId: status('Done'),
    estimateMinutes: h(10),
  });
  await make({
    ...theirs,
    parent: 'MED-1',
    points: 3,
    statusId: status('In progress'),
    estimateMinutes: h(4),
  });
  await make({ sprintId, assigneeId: manager.id, points: 8, estimateMinutes: h(16) });
  await make({ sprintId, points: 1, statusId: status('In review') });
  await make({ sprintId, assigneeId: manager.id, points: 2, estimateMinutes: h(8) });
  await make({ type: 'subtask', parent: 'MED-3' });
  await make({ assigneeId: developer.id, points: 13 });
  const log = async (person: Person, issue: number, hours: number, workedOn = '2026-12-15') =>
    person.post(`${base}/issues/MED-${issue}/time`, { minutes: h(hours), workedOn }).expect(201);
  await log(developer, 2, 6);
  await log(manager, 2, 3);
  await log(developer, 3, 4);
  await log(developer, 7, 2);
  await log(manager, 5, 1.5, today);
  await log(manager, 6, 5);
  await log(developer, 8, 2);
  const removed = await log(developer, 2, 8);
  await developer.delete(`${base}/time/${removed.body.entry.id}`).expect(204);
  await manager.post(`${base}/issues/MED-6/archive`).expect(200);

  await asOwner(
    `update sprints set state = 'active', starts_on = '2026-12-14', ends_on = '2026-12-24' where id = $1`,
    [sprintId],
  );
  await addDays(sprintId, [
    ['2026-12-14', 16, 0],
    ['2026-12-15', 16, 0],
    ['2026-12-16', 16, 5],
    // The 17th is missing, as when the server was off.
    ['2026-12-18', 17, 5],
    ['2026-12-19', 17, 5],
    [today, 17, 5],
  ]);
});

describe('a sprint added up by hand', () => {
  // The day the test runs is after the 20th, so look at the figures as they were saved.
  it('burndown: points left each day against an even plan, with work added partway', async () => {
    const { burndown } = await read(world.manager, sprintId);
    const upTo = burndown.days.filter((row: { day: string }) => row.day <= today);
    expect(
      upTo.map((row: { day: string; left: number; plan: number }) => [
        row.day.slice(8),
        row.left,
        row.plan,
      ]),
    ).toEqual([
      ['14', 16, 16],
      ['15', 16, 14],
      ['16', 11, 13],
      ['17', 11, 11],
      ['18', 12, 10],
      ['19', 12, 8],
      ['20', 12, 6],
    ]);
    expect(burndown.planned).toBe(16);
    expect(burndown.added.sinceStart).toBe(1);
    const last = burndown.days.find((row: { day: string }) => row.day === '2026-12-24');
    expect(last.plan).toBe(0);
  });

  it('progress', async () => {
    const { progress, burndown } = await read(world.manager, sprintId);
    expect(progress).toMatchObject({
      points: { total: 17, done: 5 },
      issues: { total: 4, done: 1 },
      left: 12,
      minutes: h(16.5),
      estimateMinutes: h(30),
      withoutEstimate: 1,
      over: [{ key: 'MED-3', minutes: h(2) }],
    });
    const now = burndown.days.findLast((row: { left: number | null }) => row.left !== null);
    expect(progress.behind).toBe(12 - now.plan);
  });

  it('status', async () => {
    const { status } = await read(world.manager, sprintId);
    expect(
      status.map((row: { name: string; issues: number; points: number }) => [
        row.name,
        row.issues,
        row.points,
      ]),
    ).toEqual([
      ['To do', 1, 8],
      ['In progress', 1, 3],
      ['In review', 1, 1],
      ['Done', 1, 5],
    ]);
  });

  it('time by issue, most first, with subtasks', async () => {
    const { time } = await read(world.manager, sprintId);
    expect(
      time.map((row: { key: string; minutes: number; estimateMinutes: number | null }) => [
        row.key,
        row.minutes,
        row.estimateMinutes,
      ]),
    ).toEqual([
      ['MED-2', h(9), h(10)],
      ['MED-3', h(6), h(4)],
      ['MED-5', h(1.5), null],
      ['MED-4', 0, h(16)],
    ]);
  });

  it('velocity: the last four finished sprints', async () => {
    const { velocity } = await read(world.manager, sprintId);
    expect(
      velocity.sprints.map((row: { name: string; planned: number; finished: number }) => [
        row.name,
        row.planned,
        row.finished,
      ]),
    ).toEqual([
      ['Sprint 2', 24, 21],
      ['Sprint 3', 26, 24],
      ['Sprint 4', 25, 19],
      ['Sprint 5', 27, 26],
    ]);
    expect(velocity.average).toBe(22.5);
  });

  it('workload: by open points, and never by hours', async () => {
    const { workload, progress } = await read(world.manager, sprintId);
    expect(
      workload.map((row: Record<string, unknown>) => [
        (row.person as { name: string } | null)?.name ?? null,
        row.openIssues,
        row.openPoints,
        row.doneIssues,
        row.minutes,
      ]),
    ).toEqual([
      ['Manager', 1, 8, 0, h(4.5)],
      ['Developer', 1, 3, 1, h(12)],
      [null, 1, 1, 0, 0],
    ]);
    const total = workload.reduce((sum: number, row: { minutes: number }) => sum + row.minutes, 0);
    expect(total).toBe(progress.minutes);
  });

  it('counts time logged today', async () => {
    await world.developer.post(`${world.base}/issues/MED-3/time`, { minutes: 20 }).expect(201);
    const { workload, progress } = await read(world.manager, sprintId);
    expect(workload[1]).toMatchObject({ today: 20, minutes: h(12) + 20 });
    expect(progress.minutes).toBe(h(16.5) + 20);
    const mine = (await world.developer.get(`${world.base}/projects/MED/time?person=me`)).body;
    await world.developer.delete(`${world.base}/time/${mine.entries[0].id}`).expect(204);
  });
});

describe('the filters', () => {
  it('by person and by epic narrow the issues, and leave the burndown whole', async () => {
    const whole = await read(world.manager, sprintId);
    const person = await read(world.manager, sprintId, `?person=${world.developer.id}`);
    expect(person.progress).toMatchObject({
      points: { total: 8, done: 5 },
      minutes: h(15),
      estimateMinutes: h(14),
      left: 12,
    });
    expect(person.workload).toHaveLength(1);
    expect(person.burndown).toEqual(whole.burndown);
    const epic = await read(world.manager, sprintId, '?epic=med-1');
    expect(epic.time.map((row: { key: string }) => row.key)).toEqual(['MED-2', 'MED-3']);
    expect(epic.workload.map((row: { minutes: number }) => row.minutes)).toEqual([h(12), h(3)]);
    const nobody = await read(world.manager, sprintId, '?person=none');
    expect(nobody.time.map((row: { key: string }) => row.key)).toEqual(['MED-5']);
    expect((await read(world.manager, sprintId, '?epic=XYZ-1')).time).toEqual([]);
  });
});

describe('other sprints', () => {
  it('a completed one keeps the points of its last day', async () => {
    const { progress, burndown } = await read(world.manager, finished[4]!);
    expect(progress).toMatchObject({
      points: { total: 32, done: 26 },
      left: 6,
      plan: 0,
      behind: 6,
    });
    expect(burndown.days).toHaveLength(14);
    expect(
      (await read(world.manager, finished[4]!, '?person=none')).progress.points.total,
    ).toBeNull();
  });

  it('a planned one has no burndown, and a project without a sprint has no figures', async () => {
    const other = await createWorld();
    const { base, manager } = other;
    const empty = await manager.get(`${base}/projects/MED/reports/current`).expect(200);
    expect(empty.body).toMatchObject({
      sprint: null,
      progress: null,
      burndown: null,
      velocity: { sprints: [], average: null },
    });
    await manager.get(`${base}/projects/MED/report.csv?sprint=current`).expect(404);
    const { body } = await manager.post(`${base}/projects/MED/sprints`, { name: 'Next' });
    const planned = await manager.get(`${base}/projects/MED/reports/${body.id}`).expect(200);
    expect(planned.body.burndown).toBeNull();
    // A sprint of this project isn't found through another.
    await manager.get(`${base}/projects/MED/reports/${sprintId}`).expect(404);
  });

  it('a sprint that starts and ends today has a plan of none left', async () => {
    const other = await createWorld();
    const { base, manager } = other;
    const day = new Date().toISOString().slice(0, 10);
    const { body } = await manager.post(`${base}/projects/MED/sprints`, {
      name: 'One day',
      endsOn: day,
    });
    await manager.post(`${base}/sprints/${body.id}/start`).expect(200);
    const report = await manager.get(`${base}/projects/MED/reports/current`).expect(200);
    expect(report.body.burndown.days).toEqual([{ day, total: 0, done: 0, left: 0, plan: 0 }]);
  });
});

it('exports the issues behind the figures', async () => {
  const { text } = await world.manager
    .get(`${world.base}/projects/MED/report.csv?sprint=${sprintId}`)
    .expect(200);
  const lines = text.trim().split('\r\n');
  expect(lines[2]).toBe('MED-3,T,task,In progress,Developer,3,6,4,2');
  expect(lines[3]).toBe('MED-5,T,task,In review,,1,1.5,,');
});
