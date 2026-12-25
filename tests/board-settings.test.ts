import { beforeEach, describe, expect, it } from 'vitest';
import { asOwner, createWorld, type World } from './helpers/world.js';

/* Shaping the board: statuses, the columns that show them, and what happens to the issues. */

let world: World;
let path: string;

type Status = {
  id: string;
  name: string;
  category: string;
  columnId: string | null;
  issues: number;
};
type Column = { id: string; name: string; minCards: number | null; maxCards: number | null };
type Settings = { settingsVersion: number; statuses: Status[]; columns: Column[] };

beforeEach(async () => {
  world = await createWorld();
  path = `${world.base}/projects/MED/board-settings`;
});

const read = async (): Promise<Settings> =>
  (await world.manager.get(path).expect(200)).body as Settings;

/** The board as it is, ready to change and send back. */
const asSent = (settings: Settings) => ({
  settingsVersion: settings.settingsVersion,
  statuses: settings.statuses.map(({ id, name, category }) => ({ id, name, category })),
  columns: settings.columns.map((column) => ({
    id: column.id,
    name: column.name,
    minCards: column.minCards,
    maxCards: column.maxCards,
    statuses: settings.statuses.flatMap((status, place) =>
      status.columnId === column.id ? [place] : [],
    ),
  })),
});

const save = (body: object) => world.manager.put(path, body);
const issueAt = (key: string) => `${world.base}/issues/${key}`;
const create = async (fields: object = {}) =>
  (
    await world.developer
      .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'A task', ...fields })
      .expect(201)
  ).body;
const change = async (key: string, fields: object) => {
  const { body } = await world.developer.get(issueAt(key)).expect(200);
  return world.developer.patch(issueAt(key), { version: body.version, ...fields });
};
const idOf = (settings: Settings, name: string) =>
  settings.statuses.find((status) => status.name === name)!.id;
const history = async (key: string) =>
  (await world.viewer.get(`${issueAt(key)}/activity?show=history`)).body.entries as {
    action: string;
    field: string;
    oldValue: { name: string } | null;
    newValue: { name: string } | null;
    by: { name: string };
  }[];

describe('reading the board settings', () => {
  it('gives the four statuses, a column each, and how many issues are in them', async () => {
    await create();
    const settings = await read();
    expect(settings.settingsVersion).toBe(1);
    expect(
      settings.statuses.map((status) => [status.name, status.category, status.issues]),
    ).toEqual([
      ['To do', 'todo', 1],
      ['In progress', 'active', 0],
      ['In review', 'active', 0],
      ['Done', 'done', 0],
    ]);
    expect(settings.columns.map((column) => column.name)).toEqual([
      'To do',
      'In progress',
      'In review',
      'Done',
    ]);
    for (const status of settings.statuses) {
      expect(status.columnId).toBe(
        settings.columns.find((column) => column.name === status.name)!.id,
      );
    }
  });

  it('counts archived issues too, because they move with the status', async () => {
    const issue = await create();
    await world.developer.post(`${issueAt(issue.key)}/archive`).expect(200);
    const settings = await read();
    expect(settings.statuses[0]!.issues).toBe(1);
  });
});

describe('building a board', () => {
  it('makes Backlog, Doing with two statuses, Review and Done', async () => {
    const before = await read();
    const sent = asSent(before);
    // Blocked is new, and joins In progress in one column called Doing.
    sent.statuses.splice(2, 0, { id: null, name: 'Blocked', category: 'active' } as never);
    const saved = (
      await save({
        ...sent,
        columns: [
          {
            id: before.columns[0]!.id,
            name: 'Backlog',
            minCards: null,
            maxCards: null,
            statuses: [0],
          },
          { id: before.columns[1]!.id, name: 'Doing', minCards: 3, maxCards: 5, statuses: [1, 2] },
          {
            id: before.columns[2]!.id,
            name: 'Review',
            minCards: null,
            maxCards: null,
            statuses: [3],
          },
          {
            id: before.columns[3]!.id,
            name: 'Done',
            minCards: null,
            maxCards: null,
            statuses: [4],
          },
        ],
      }).expect(200)
    ).body as Settings;

    expect(saved.settingsVersion).toBe(2);
    expect(saved.statuses.map((status) => status.name)).toEqual([
      'To do',
      'In progress',
      'Blocked',
      'In review',
      'Done',
    ]);
    expect(saved.columns.map((column) => [column.name, column.minCards, column.maxCards])).toEqual([
      ['Backlog', null, null],
      ['Doing', 3, 5],
      ['Review', null, null],
      ['Done', null, null],
    ]);
    const doing = saved.columns[1]!.id;
    expect(saved.statuses.filter((status) => status.columnId === doing).map((s) => s.name)).toEqual(
      ['In progress', 'Blocked'],
    );
    const entry = (
      await world.manager.get(`${world.base}/projects/MED/activity`).expect(200)
    ).body.changes.find((row: { action: string }) => row.action === 'board.changed');
    expect(entry.by.name).toBe('Manager');
    expect(entry.newValue.columns[1]).toMatchObject({ name: 'Doing', minCards: 3, maxCards: 5 });
  });

  it('leaves a status off the board, and its issues out of it', async () => {
    const before = await read();
    const issue = await create();
    const sent = asSent(before);
    sent.statuses.push({ id: null, name: 'Won’t do', category: 'done' } as never);
    const saved = (await save(sent).expect(200)).body as Settings;
    const off = saved.statuses.find((status) => status.name === 'Won’t do')!;
    expect(off.columnId).toBeNull();

    await change(issue.key, { statusId: off.id });
    // It still shows in lists and search. The board itself is checked in tests/board.test.ts.
    const list = (await world.viewer.get(`${world.base}/issues?project=MED`).expect(200)).body;
    expect(list.issues.map((row: { key: string }) => row.key)).toContain(issue.key);
  });

  it('refuses a column that holds one status twice, or a status in two columns', async () => {
    const before = await read();
    const sent = asSent(before);
    const twice = await save({
      ...sent,
      columns: [{ ...sent.columns[0]!, statuses: [0, 0] }, ...sent.columns.slice(1)],
    });
    expect(twice.status).toBe(400);
    const both = await save({
      ...sent,
      columns: [
        { ...sent.columns[0]!, statuses: [0] },
        { ...sent.columns[1]!, statuses: [0, 1] },
        ...sent.columns.slice(2),
      ],
    });
    expect(both.status).toBe(400);
    expect((await read()).settingsVersion).toBe(1);
  });

  it('refuses two statuses or two columns with one name, whatever the capitals', async () => {
    const before = await read();
    const sent = asSent(before);
    const statuses = await save({
      ...sent,
      statuses: [{ id: null, name: 'to DO', category: 'todo' }, ...sent.statuses],
      columns: sent.columns.map((column) => ({
        ...column,
        statuses: column.statuses.map((place) => place + 1),
      })),
    });
    expect(statuses.status).toBe(400);
    expect(statuses.body.error.details.fields.statuses).toMatch(/one name once/);
    const columns = await save({
      ...sent,
      columns: [{ ...sent.columns[0]!, name: 'DONE' }, ...sent.columns.slice(1)],
    });
    expect(columns.status).toBe(400);
  });

  it('lets two statuses swap names in one save', async () => {
    const before = await read();
    const sent = asSent(before);
    sent.statuses[1]!.name = 'In review';
    sent.statuses[2]!.name = 'In progress';
    const saved = (await save(sent).expect(200)).body as Settings;
    expect(saved.statuses.map((status) => status.name)).toEqual([
      'To do',
      'In review',
      'In progress',
      'Done',
    ]);
  });

  it('keeps at least one To do and one Done status', async () => {
    const before = await read();
    const sent = asSent(before);
    const withoutTodo = await save({
      settingsVersion: sent.settingsVersion,
      statuses: sent.statuses.slice(1),
      columns: [],
      removed: [{ id: idOf(before, 'To do'), moveTo: 0 }],
    });
    expect(withoutTodo.status).toBe(400);
    const withoutDone = await save({
      settingsVersion: sent.settingsVersion,
      statuses: sent.statuses.slice(0, 3),
      columns: [],
      removed: [{ id: idOf(before, 'Done'), moveTo: 0 }],
    });
    expect(withoutDone.status).toBe(400);
    expect((await read()).statuses).toHaveLength(4);
  });

  it('refuses a status that is neither kept nor removed', async () => {
    const before = await read();
    const sent = asSent(before);
    // To do and Done stay, so only the "send every status" rule is left to break.
    const response = await save({
      settingsVersion: sent.settingsVersion,
      statuses: sent.statuses.filter((status) => status.name !== 'In progress'),
      columns: [],
    });
    expect(response.status).toBe(400);
    expect(response.body.error.details.fields.statuses).toMatch(/neither kept nor removed/);
  });

  it('refuses a column whose smallest is above its largest', async () => {
    const before = await read();
    const sent = asSent(before);
    const response = await save({
      ...sent,
      columns: [{ ...sent.columns[0]!, minCards: 5, maxCards: 3 }, ...sent.columns.slice(1)],
    });
    expect(response.status).toBe(400);
  });

  it('removes a column without touching an issue', async () => {
    const before = await read();
    const issue = await create();
    const sent = asSent(before);
    const saved = (
      await save({ ...sent, columns: [{ ...sent.columns[0]!, statuses: [0] }] }).expect(200)
    ).body as Settings;
    expect(saved.columns).toHaveLength(1);
    expect(saved.statuses.filter((status) => status.columnId === null)).toHaveLength(3);
    const after = await world.viewer.get(issueAt(issue.key)).expect(200);
    expect(after.body.status.name).toBe('To do');
    expect(after.body.version).toBe(1);
  });
});

describe('removing a status', () => {
  it('moves its issues, archived ones too, and keeps each move in history', async () => {
    const before = await read();
    const open = await create();
    const archived = await create({ title: 'Archived' });
    await change(open.key, { statusId: idOf(before, 'In review') });
    await change(archived.key, { statusId: idOf(before, 'In review') });
    await world.developer.post(`${issueAt(archived.key)}/archive`).expect(200);

    const sent = asSent(before);
    const kept = sent.statuses.filter((status) => status.name !== 'In review');
    await save({
      settingsVersion: sent.settingsVersion,
      statuses: kept,
      columns: [
        { id: null, name: 'Backlog', minCards: null, maxCards: null, statuses: [0] },
        { id: null, name: 'Doing', minCards: null, maxCards: null, statuses: [1] },
        { id: null, name: 'Done', minCards: null, maxCards: null, statuses: [2] },
      ],
      // Back to In progress, which is now at place 1.
      removed: [{ id: idOf(before, 'In review'), moveTo: 1 }],
    }).expect(200);

    const moved = await world.viewer.get(issueAt(open.key)).expect(200);
    expect(moved.body.status.name).toBe('In progress');
    const entries = await history(open.key);
    const latest = entries[0]!;
    expect(latest.field).toBe('status');
    expect(latest.oldValue!.name).toBe('In review');
    expect(latest.newValue!.name).toBe('In progress');
    expect(latest.by.name).toBe('Manager');
    // The archived one went with it.
    const rows = await asOwner<{ name: string }>(
      `select s.name from issues i join statuses s on s.id = i.status_id where i.id = $1`,
      [archived.id],
    );
    expect(rows[0]!.name).toBe('In progress');
  });

  it('sets or clears the completed date by the category it lands in', async () => {
    const before = await read();
    const issue = await create();
    await change(issue.key, { statusId: idOf(before, 'In review') });
    const sent = asSent(before);
    await save({
      settingsVersion: sent.settingsVersion,
      statuses: sent.statuses.filter((status) => status.name !== 'In review'),
      columns: [],
      // Into Done, at place 2 once In review has gone.
      removed: [{ id: idOf(before, 'In review'), moveTo: 2 }],
    }).expect(200);
    const after = await world.viewer.get(issueAt(issue.key)).expect(200);
    expect(after.body.status.name).toBe('Done');
    expect(after.body.completedAt).not.toBeNull();
  });

  it('refuses a card moved into a status while it is being removed', async () => {
    const before = await read();
    const issue = await create();
    const sent = asSent(before);
    const review = idOf(before, 'In review');
    // Both start before either finishes. The project's lock decides the order.
    const [saved, moved] = await Promise.all([
      save({
        settingsVersion: sent.settingsVersion,
        statuses: sent.statuses.filter((status) => status.name !== 'In review'),
        columns: [],
        removed: [{ id: review, moveTo: 1 }],
      }),
      change(issue.key, { statusId: review }),
    ]);
    expect(saved.status).toBe(200);
    // Either the card moved first and was carried over, or the status had gone and it was refused.
    const after = await world.viewer.get(issueAt(issue.key)).expect(200);
    expect(['To do', 'In progress']).toContain(after.body.status.name);
    // Refused because the status had gone, or carried over because the card got there first.
    expect([200, 400, 404], moved.text).toContain(moved.status);
    const left = await asOwner<{ n: string }>(
      `select count(*)::text as n from issues where status_id = $1`,
      [review],
    );
    expect(left[0]!.n).toBe('0');
  });
});

describe('two people saving at once', () => {
  it('keeps the first save and refuses the second, losing nothing', async () => {
    const before = await read();
    const sent = asSent(before);
    const first = { ...sent, columns: sent.columns.map((c) => ({ ...c, name: `A ${c.name}` })) };
    const second = { ...sent, columns: sent.columns.map((c) => ({ ...c, name: `B ${c.name}` })) };
    await save(first).expect(200);
    const late = await save(second);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('settings_changed');
    expect(late.body.error.details.settingsVersion).toBe(2);
    const after = await read();
    expect(after.columns.map((column) => column.name)).toEqual([
      'A To do',
      'A In progress',
      'A In review',
      'A Done',
    ]);
    // Reading again and saving works.
    await save({
      ...asSent(after),
      columns: second.columns.map((c, i) => ({ ...c, id: after.columns[i]!.id })),
    }).expect(200);
    expect((await read()).columns[0]!.name).toBe('B To do');
  });

  it('only one of two saves sent together wins', async () => {
    const before = await read();
    const sent = asSent(before);
    const results = await Promise.all([
      save({ ...sent, columns: sent.columns.map((c) => ({ ...c, name: `X ${c.name}` })) }),
      save({ ...sent, columns: sent.columns.map((c) => ({ ...c, name: `Y ${c.name}` })) }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await read()).settingsVersion).toBe(2);
  });
});

describe('changing a category', () => {
  it('gives and takes the completed date, and keeps the burndown right', async () => {
    const before = await read();
    const sprint = (
      await world.manager
        .post(`${world.base}/projects/MED/sprints`, { name: 'Sprint 1', endsOn: '2099-01-01' })
        .expect(201)
    ).body;
    await world.manager.post(`${world.base}/sprints/${sprint.id}/start`).expect(200);
    const a = await create({ sprintId: sprint.id, points: 5 });
    const b = await create({ sprintId: sprint.id, points: 3 });
    await change(a.key, { statusId: idOf(before, 'In review') });
    await change(b.key, { statusId: idOf(before, 'In progress') });

    const today = async () =>
      (
        await asOwner<{ total: number; done: number }>(
          `select points_total as total, points_done as done from sprint_days
           where sprint_id = $1 order by day desc limit 1`,
          [sprint.id],
        )
      )[0]!;
    expect(await today()).toEqual({ total: 8, done: 0 });

    // In review now counts as finished.
    const sent = asSent(before);
    sent.statuses[2]!.category = 'done';
    await save(sent).expect(200);
    const afterDone = await world.viewer.get(issueAt(a.key)).expect(200);
    expect(afterDone.body.completedAt).not.toBeNull();
    expect(await today()).toEqual({ total: 8, done: 5 });
    // Added up by hand: 5 of 8 points are in a done status.
    const counted = await asOwner<{ total: string; done: string }>(
      `select coalesce(sum(i.points), 0)::text as total,
         coalesce(sum(i.points) filter (where s.category = 'done'), 0)::text as done
       from issues i join statuses s on s.id = i.status_id where i.sprint_id = $1`,
      [sprint.id],
    );
    expect(counted[0]).toEqual({ total: '8', done: '5' });

    // And back again.
    const now = await read();
    const back = asSent(now);
    back.statuses[2]!.category = 'active';
    await save(back).expect(200);
    const afterOpen = await world.viewer.get(issueAt(a.key)).expect(200);
    expect(afterOpen.body.completedAt).toBeNull();
    expect(await today()).toEqual({ total: 8, done: 0 });
  });

  it('sends an issue that is open again out of a completed sprint', async () => {
    const before = await read();
    const sprint = (
      await world.manager
        .post(`${world.base}/projects/MED/sprints`, { name: 'Sprint 1', endsOn: '2099-01-01' })
        .expect(201)
    ).body;
    await world.manager.post(`${world.base}/sprints/${sprint.id}/start`).expect(200);
    const issue = await create({ sprintId: sprint.id, points: 2 });
    await change(issue.key, { statusId: idOf(before, 'Done') });
    await world.manager
      .post(`${world.base}/sprints/${sprint.id}/complete`, { moveUnfinishedTo: 'backlog' })
      .expect(200);
    expect((await world.viewer.get(issueAt(issue.key))).body.sprint.id).toBe(sprint.id);

    // Done becomes work under way, so the issue is open again and leaves the finished sprint.
    const sent = asSent(before);
    sent.statuses[3]!.category = 'active';
    sent.statuses.push({ id: null, name: 'Shipped', category: 'done' } as never);
    await save(sent).expect(200);
    const after = await world.viewer.get(issueAt(issue.key)).expect(200);
    expect(after.body.completedAt).toBeNull();
    expect(after.body.sprint).toBeNull();
    // The sprint's own record didn't change.
    const rows = await asOwner<{ total: number; done: number }>(
      `select points_total as total, points_done as done from sprint_days
       where sprint_id = $1 order by day desc limit 1`,
      [sprint.id],
    );
    expect(rows[0]).toEqual({ total: 2, done: 2 });
  });
});

describe('after the board changes', () => {
  it('shows the new statuses everywhere, and leaves a completed sprint alone', async () => {
    const before = await read();
    const sprint = (
      await world.manager
        .post(`${world.base}/projects/MED/sprints`, { name: 'Sprint 1', endsOn: '2099-01-01' })
        .expect(201)
    ).body;
    await world.manager.post(`${world.base}/sprints/${sprint.id}/start`).expect(200);
    const done = await create({ sprintId: sprint.id, points: 3 });
    await change(done.key, { statusId: idOf(before, 'Done') });
    await world.manager
      .post(`${world.base}/sprints/${sprint.id}/complete`, { moveUnfinishedTo: 'backlog' })
      .expect(200);
    const wasReport = (
      await world.manager.get(`${world.base}/projects/MED/reports/${sprint.id}`).expect(200)
    ).body;
    const open = await create();
    await change(open.key, { statusId: idOf(before, 'In review') });

    // Rename one, add one, remove one.
    const sent = asSent(before);
    sent.statuses[2]!.name = 'Checking';
    sent.statuses.push({ id: null, name: 'Parked', category: 'todo' } as never);
    await save({
      ...sent,
      columns: [
        ...sent.columns,
        { id: null, name: 'Parked', minCards: null, maxCards: null, statuses: [4] },
      ],
      removed: [{ id: idOf(before, 'In progress'), moveTo: 0 }],
    }).expect(400); // In progress is still in the list above.

    const kept = sent.statuses.filter((status) => status.name !== 'In progress');
    const saved = (
      await save({
        settingsVersion: sent.settingsVersion,
        statuses: kept,
        columns: [
          { id: null, name: 'Backlog', minCards: null, maxCards: null, statuses: [0] },
          { id: null, name: 'Checking', minCards: null, maxCards: null, statuses: [1] },
          { id: null, name: 'Done', minCards: null, maxCards: null, statuses: [2] },
          { id: null, name: 'Parked', minCards: null, maxCards: null, statuses: [3] },
        ],
        removed: [{ id: idOf(before, 'In progress'), moveTo: 0 }],
      }).expect(200)
    ).body as Settings;
    expect(saved.statuses.map((status) => status.name)).toEqual([
      'To do',
      'Checking',
      'Done',
      'Parked',
    ]);

    // The project, the board, the issue and search all say Checking.
    const project = (await world.viewer.get(`${world.base}/projects/MED`).expect(200)).body;
    expect(project.statuses.map((s: { name: string }) => s.name)).toEqual([
      'To do',
      'Checking',
      'Done',
      'Parked',
    ]);
    const board = (await world.viewer.get(`${world.base}/projects/MED/board`).expect(200)).body;
    expect(
      board.columns.flatMap((c: { statuses: { name: string }[] }) => c.statuses.map((s) => s.name)),
    ).toEqual(['To do', 'Checking', 'Done', 'Parked']);
    const issue = (await world.viewer.get(issueAt(open.key)).expect(200)).body;
    expect(issue.status.name).toBe('Checking');
    const found = (
      await world.viewer.get(`${world.base}/issues?project=MED&status=Checking`).expect(200)
    ).body;
    expect(found.issues.map((row: { key: string }) => row.key)).toEqual([open.key]);

    // The completed sprint kept its figures and the names it had.
    const nowReport = (
      await world.manager.get(`${world.base}/projects/MED/reports/${sprint.id}`).expect(200)
    ).body;
    expect(nowReport.points).toEqual(wasReport.points);
    expect(nowReport.issues).toBe(wasReport.issues);
  });
});
