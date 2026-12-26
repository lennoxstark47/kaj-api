import { beforeEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './helpers/world.js';

/* The board's answer once a project shapes it: columns with statuses, limits, and what is off it. */

let world: World;
let settingsPath: string;

type Status = { id: string; name: string; category: string; columnId: string | null };
type Settings = { settingsVersion: number; statuses: Status[]; columns: { id: string }[] };
type Column = {
  id: string;
  name: string;
  statuses: { id: string; name: string }[];
  minCards: number | null;
  maxCards: number | null;
  cards: number;
  issues: { key: string; statusId: string }[];
};

beforeEach(async () => {
  world = await createWorld();
  settingsPath = `${world.base}/projects/MED/board-settings`;
});

const settings = async (): Promise<Settings> =>
  (await world.manager.get(settingsPath).expect(200)).body as Settings;
const board = async (query = '') =>
  (await world.viewer.get(`${world.base}/projects/MED/board${query}`).expect(200)).body as {
    columns: Column[];
    offBoard: number;
  };
const create = async (fields: object = {}) =>
  (
    await world.developer
      .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'A task', ...fields })
      .expect(201)
  ).body;
const move = async (key: string, statusId: string) => {
  const { body } = await world.developer.get(`${world.base}/issues/${key}`).expect(200);
  return world.developer
    .patch(`${world.base}/issues/${key}`, { version: body.version, statusId })
    .expect(200);
};

/** Backlog, Doing (In progress and Blocked), Review, Done, with a limit on Doing. */
async function shapeTheBoard() {
  const before = await settings();
  const statuses = [
    ...before.statuses.slice(0, 2).map(({ id, name, category }) => ({ id, name, category })),
    { id: null, name: 'Blocked', category: 'active' },
    ...before.statuses.slice(2).map(({ id, name, category }) => ({ id, name, category })),
  ];
  const saved = (
    await world.manager
      .put(settingsPath, {
        settingsVersion: before.settingsVersion,
        statuses,
        columns: [
          {
            id: before.columns[0]!.id,
            name: 'Backlog',
            minCards: null,
            maxCards: null,
            statuses: [0],
          },
          { id: before.columns[1]!.id, name: 'Doing', minCards: 2, maxCards: 3, statuses: [1, 2] },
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
      })
      .expect(200)
  ).body as Settings;
  const byName = Object.fromEntries(saved.statuses.map((status) => [status.name, status.id]));
  return { saved, byName };
}

describe('a board with several statuses in a column', () => {
  it('gives each column its statuses, its limits and its cards in one order', async () => {
    const { byName } = await shapeTheBoard();
    const a = await create({ title: 'First' });
    const b = await create({ title: 'Second' });
    const c = await create({ title: 'Third' });
    await move(a.key, byName['In progress']!);
    await move(b.key, byName.Blocked!);
    await move(c.key, byName['In progress']!);

    const { columns } = await board();
    expect(columns.map((column) => column.name)).toEqual(['Backlog', 'Doing', 'Review', 'Done']);
    const doing = columns[1]!;
    expect(doing.statuses.map((status) => status.name)).toEqual(['In progress', 'Blocked']);
    expect([doing.minCards, doing.maxCards]).toEqual([2, 3]);
    expect(doing.cards).toBe(3);
    // One list, in the order the cards sit in, whichever status they are in.
    expect(doing.issues.map((issue) => issue.key)).toEqual([a.key, b.key, c.key]);
    expect(doing.issues.map((issue) => issue.statusId)).toEqual([
      byName['In progress'],
      byName.Blocked,
      byName['In progress'],
    ]);
  });

  it('counts cards for the limit even when the board is filtered', async () => {
    const { byName } = await shapeTheBoard();
    const task = await create({ type: 'task' });
    const bug = await create({ type: 'bug' });
    const epic = await create({ type: 'epic' });
    await move(task.key, byName['In progress']!);
    await move(bug.key, byName.Blocked!);
    await move(epic.key, byName['In progress']!);

    const all = await board();
    // The epic doesn't count, as a limit is about cards.
    expect(all.columns[1]!.cards).toBe(2);
    const bugsOnly = await board('?types=bug');
    expect(bugsOnly.columns[1]!.issues).toHaveLength(1);
    expect(bugsOnly.columns[1]!.cards).toBe(2);
  });
});

describe('statuses that are not on the board', () => {
  it('counts their issues and shows none of them', async () => {
    const before = await settings();
    const sent = {
      settingsVersion: before.settingsVersion,
      statuses: [
        ...before.statuses.map(({ id, name, category }) => ({ id, name, category })),
        { id: null, name: 'Won’t do', category: 'done' },
      ],
      columns: before.columns.map((column, place) => ({
        id: column.id,
        name: `C${place}`,
        minCards: null,
        maxCards: null,
        statuses: [place],
      })),
    };
    const saved = (await world.manager.put(settingsPath, sent).expect(200)).body as Settings;
    const off = saved.statuses.find((status) => status.name === 'Won’t do')!;
    expect(off.columnId).toBeNull();

    const kept = await create({ title: 'Kept' });
    const dropped = await create({ title: 'Dropped' });
    await move(dropped.key, off.id);

    const { columns, offBoard } = await board();
    expect(offBoard).toBe(1);
    expect(columns.flatMap((column) => column.issues.map((issue) => issue.key))).toEqual([
      kept.key,
    ]);
    // It is still in the lists.
    const list = (await world.viewer.get(`${world.base}/issues?project=MED`).expect(200)).body;
    expect(list.issues.map((row: { key: string }) => row.key)).toContain(dropped.key);
  });

  it('is zero on a board where every status has a column', async () => {
    await create();
    expect((await board()).offBoard).toBe(0);
  });
});
