import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { contents } from './helpers/check-routes.js';
import { claudeOf } from './helpers/claude.js';
import { asOwner, createWorld, type Person, type World } from './helpers/world.js';

/*
 * Phase 8.1. The workflow has no route of its own yet, so these tests write the moves straight into
 * the database, the way 8.2 will. What they check is the one function that decides a move.
 */

let world: World;
let status: Record<string, string>;

beforeEach(async () => {
  world = await createWorld();
  const { body } = await world.manager.get(`${world.base}/projects/MED`).expect(200);
  status = Object.fromEntries(
    (body.statuses as { id: string; name: string }[]).map((item) => [item.name, item.id]),
  );
});

type Move = {
  name?: string;
  from?: string | null;
  to: string;
  who?: 'anyone' | 'assignee' | 'managers';
  fields?: string[];
  subtasks?: boolean;
};

/** Turns the workflow on with exactly these moves. */
const restrict = async (...moves: Move[]) => {
  await asOwner(`update projects set workflow = 'restricted' where id = $1`, [world.projectId]);
  await asOwner('delete from workflow_transitions where project_id = $1', [world.projectId]);
  for (const move of moves) {
    await asOwner(
      `insert into workflow_transitions
         (workspace_id, project_id, from_status_id, to_status_id, who, required_fields, subtasks_done,
          name)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        world.workspaceId,
        world.projectId,
        move.from === undefined ? null : move.from,
        move.to,
        move.who ?? 'anyone',
        move.fields ?? [],
        move.subtasks ?? false,
        move.name ?? null,
      ],
    );
  }
};

const issueAt = (key: string) => `${world.base}/issues/${key}`;

const create = async (fields: object = {}, person: Person = world.developer) => {
  const response = await person.post(`${world.base}/issues`, {
    project: 'MED',
    type: 'task',
    title: 'A task',
    ...fields,
  });
  return response;
};

const made = async (fields: object = {}) => (await create(fields)).body as { key: string };

/** Changes an issue whatever its version is now, as the person given. */
const change = async (key: string, fields: object, person: Person = world.developer) => {
  const { body } = await person.get(issueAt(key)).expect(200);
  return person.patch(issueAt(key), { version: body.version, ...fields });
};

/** The change must be accepted. */
const changed = async (key: string, fields: object, person: Person = world.developer) => {
  const response = await change(key, fields, person);
  expect(response.status, response.text).toBe(200);
  return response;
};

const moveTo = async (key: string, statusId: string, person: Person = world.developer) => {
  const { body } = await person.get(issueAt(key)).expect(200);
  return person.post(`${issueAt(key)}/move`, { version: body.version, statusId });
};

const statusOf = async (key: string) =>
  (await world.manager.get(issueAt(key)).expect(200)).body.status.name as string;

describe('an open workflow', () => {
  it('lets any status go to any other, as before', async () => {
    const issue = await made();
    await changed(issue.key, { statusId: status.Done });
    expect(await statusOf(issue.key)).toBe('Done');
  });

  it('lets an issue be created straight into Done', async () => {
    const response = await create({ statusId: status.Done });
    expect(response.status).toBe(201);
  });
});

describe('a restricted workflow', () => {
  it('refuses a move that is not in the list, and says where it can go', async () => {
    await restrict({ from: status['To do'], to: status['In progress']! });
    const issue = await made();
    const response = await change(issue.key, { statusId: status.Done });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('move_not_allowed');
    expect(response.body.error.message).toBe(
      `${issue.key} can't go from To do to Done. From To do it can go to: In progress.`,
    );
    expect(response.body.error.details.allowed).toEqual([
      { id: status['In progress'], name: 'In progress' },
    ]);
    expect(await statusOf(issue.key)).toBe('To do');
  });

  it('says so when a status leads nowhere', async () => {
    await restrict({ from: status['In progress'], to: status.Done! });
    const issue = await made();
    const response = await change(issue.key, { statusId: status['In progress'] });
    expect(response.body.error.message).toBe(
      `${issue.key} can't go from To do to In progress. From To do it can't go anywhere.`,
    );
  });

  it('allows a move that is in the list', async () => {
    await restrict({ from: status['To do'], to: status['In progress']! });
    const issue = await made();
    await changed(issue.key, { statusId: status['In progress'] });
    expect(await statusOf(issue.key)).toBe('In progress');
  });

  it('allows a move from any status', async () => {
    await restrict({ from: null, to: status.Done! });
    const issue = await made();
    await changed(issue.key, { statusId: status.Done });
    expect(await statusOf(issue.key)).toBe('Done');
  });

  it('uses the exact move, not the one for any status, because it says more', async () => {
    await restrict(
      { from: null, to: status.Done!, who: 'anyone' },
      { from: status['To do'], to: status.Done!, who: 'managers' },
    );
    const issue = await made();
    expect((await change(issue.key, { statusId: status.Done })).status).toBe(403);
    await changed(issue.key, { statusId: status.Done }, world.manager);
  });

  it('refuses the move route as well as a change', async () => {
    await restrict({ from: status['To do'], to: status['In progress']! });
    const issue = await made();
    const response = await moveTo(issue.key, status.Done!);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('move_not_allowed');
  });

  it('leaves the order free to change', async () => {
    await restrict({ from: status['To do'], to: status['In progress']! });
    const first = await made({ title: 'First' });
    const second = await made({ title: 'Second' });
    const { body } = await world.developer.get(issueAt(second.key)).expect(200);
    await world.developer
      .post(`${issueAt(second.key)}/move`, { version: body.version, before: first.key })
      .expect(200);
  });
});

describe('who may make a move', () => {
  const table = [
    { who: 'anyone', developer: 200, assignee: 200, manager: 200 },
    { who: 'assignee', developer: 403, assignee: 200, manager: 200 },
    { who: 'managers', developer: 403, assignee: 403, manager: 200 },
  ] as const;

  for (const row of table) {
    it(`"${row.who}": developer ${row.developer}, assignee ${row.assignee}, manager ${row.manager}`, async () => {
      for (const [role, expected] of [
        ['developer', row.developer],
        ['assignee', row.assignee],
        ['manager', row.manager],
      ] as const) {
        await restrict({ from: status['To do'], to: status['In progress']!, who: row.who });
        const assigneeId = role === 'assignee' ? world.developer.id : world.viewer.id;
        const issue = await made({ assigneeId });
        const person = role === 'manager' ? world.manager : world.developer;
        const response = await change(issue.key, { statusId: status['In progress'] }, person);
        expect(response.status, `${row.who} as ${role}: ${response.text}`).toBe(expected);
      }
    });
  }

  it('tells the person who may make the move', async () => {
    await restrict({ from: status['To do'], to: status.Done!, who: 'managers' });
    const issue = await made();
    const response = await change(issue.key, { statusId: status.Done });
    expect(response.status).toBe(403);
    expect(response.body.error.details.permission).toBe('issue.move_restricted');
  });

  it('refuses a viewer before the workflow is even asked', async () => {
    await restrict({ from: status['To do'], to: status['In progress']!, who: 'anyone' });
    const issue = await made();
    const response = await change(issue.key, { statusId: status['In progress'] }, world.viewer);
    expect(response.status).toBe(403);
    expect(response.body.error.details.permission).toBe('issue.write');
  });
});

describe('what must be filled in', () => {
  const table = [
    { field: 'assignee', says: 'an assignee', fill: () => ({ assigneeId: world.developer.id }) },
    { field: 'points', says: 'its story points', fill: () => ({ points: 3 }) },
    { field: 'estimate', says: 'a time estimate', fill: () => ({ estimateMinutes: 90 }) },
    { field: 'due', says: 'a due date', fill: () => ({ dueOn: '2099-01-01' }) },
    { field: 'description', says: 'a description', fill: () => ({ description: 'Why' }) },
  ];

  for (const row of table) {
    it(`${row.field}: refuses while it is empty, allows once it is set`, async () => {
      await restrict({
        from: status['To do'],
        to: status['In progress']!,
        fields: [row.field],
      });
      const issue = await made();
      const refused = await change(issue.key, { statusId: status['In progress'] });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('move_not_ready');
      expect(refused.body.error.message).toBe(
        `Before ${issue.key} can go to In progress, set ${row.says}.`,
      );
      expect(refused.body.error.details.missing).toEqual([row.field]);

      // Filled in by the same change, because the workflow judges what the issue will be.
      await changed(issue.key, { statusId: status['In progress'], ...row.fill() });
      expect(await statusOf(issue.key)).toBe('In progress');
    });
  }

  it('asks for everything that is missing at once', async () => {
    await restrict({
      from: status['To do'],
      to: status['In progress']!,
      fields: ['points', 'due', 'description'],
    });
    const issue = await made();
    const response = await change(issue.key, { statusId: status['In progress'] });
    expect(response.body.error.message).toBe(
      `Before ${issue.key} can go to In progress, set its story points, a due date and a description.`,
    );
    expect(response.body.error.details.missing).toEqual(['points', 'due', 'description']);
  });

  it('counts a description of only spaces as empty', async () => {
    await restrict({ from: status['To do'], to: status['In progress']!, fields: ['description'] });
    const issue = await made({ description: '   ' });
    expect((await change(issue.key, { statusId: status['In progress'] })).status).toBe(409);
  });
});

describe('subtasks that must be finished', () => {
  const withSubtasks = async () => {
    await restrict({ from: status['To do'], to: status.Done!, subtasks: true });
    const parent = await made({ title: 'Parent' });
    const one = await made({ type: 'subtask', title: 'One', parent: parent.key });
    const two = await made({ type: 'subtask', title: 'Two', parent: parent.key });
    return { parent, one, two };
  };

  it('refuses while subtasks are open, and names them', async () => {
    const { parent, one, two } = await withSubtasks();
    const response = await change(parent.key, { statusId: status.Done });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('move_not_ready');
    expect(response.body.error.message).toBe(
      `Before ${parent.key} can go to Done, finish 2 subtasks (${one.key}, ${two.key}).`,
    );
    expect(response.body.error.details.subtasks).toEqual([one.key, two.key]);
  });

  it('allows it once they are all finished', async () => {
    const { parent, one, two } = await withSubtasks();
    await restrict(
      { from: status['To do'], to: status.Done!, subtasks: true },
      { from: null, to: status.Done! },
    );
    for (const subtask of [one, two]) {
      await changed(subtask.key, { statusId: status.Done });
    }
    await changed(parent.key, { statusId: status.Done });
  });

  it('ignores an archived subtask', async () => {
    const { parent, one, two } = await withSubtasks();
    await world.developer.post(`${issueAt(one.key)}/archive`, {}).expect(200);
    await world.developer.post(`${issueAt(two.key)}/archive`, {}).expect(200);
    await changed(parent.key, { statusId: status.Done });
  });

  it('asks for the fields and the subtasks together', async () => {
    await restrict({
      from: status['To do'],
      to: status.Done!,
      fields: ['points'],
      subtasks: true,
    });
    const parent = await made({ title: 'Parent' });
    const one = await made({ type: 'subtask', title: 'One', parent: parent.key });
    const response = await change(parent.key, { statusId: status.Done });
    expect(response.body.error.message).toBe(
      `Before ${parent.key} can go to Done, set its story points and finish 1 subtask (${one.key}).`,
    );
  });
});

describe('creating an issue under a restricted workflow', () => {
  it('starts in a todo status without being asked', async () => {
    await restrict({ from: status['To do'], to: status['In progress']! });
    const response = await create();
    expect(response.status).toBe(201);
    expect(response.body.status.name).toBe('To do');
  });

  it('refuses a start anywhere else, and says where it may start', async () => {
    await restrict({ from: status['To do'], to: status['In progress']! });
    const response = await create({ statusId: status.Done });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('move_not_allowed');
    expect(response.body.error.message).toBe(
      "A new issue can't start in Done. It can start in: To do.",
    );
  });

  it('allows a start in any todo status', async () => {
    await restrict({ from: status['To do'], to: status['In progress']! });
    await create({ statusId: status['To do'] }).then((r) => expect(r.status).toBe(201));
  });
});

describe('nothing but the issue service writes a status', () => {
  const allowed = new Set([
    // The one place a move is decided.
    'services/issues.ts',
    // Removing a status moves its issues without asking the workflow, by design.
    'services/board-settings.ts',
  ]);

  const filesIn = async (dir: string): Promise<string[]> => {
    const found: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) found.push(...(await filesIn(path)));
      else if (entry.name.endsWith('.ts')) found.push(path);
    }
    return found;
  };

  it('is true of every file in src', async () => {
    const root = new URL('../src/', import.meta.url).pathname;
    const writers: string[] = [];
    for (const path of await filesIn(root)) {
      const text = await readFile(path, 'utf8');
      const writes = text.match(/\.(set|values)\(\s*[\s\S]{0,2000}?\)\s*[;.\n]/g) ?? [];
      if (writes.some((block) => /\bstatusId\b/.test(block))) {
        writers.push(path.slice(root.length));
      }
    }
    expect(new Set(writers)).toEqual(allowed);
  });
});

describe('reading and saving the workflow', () => {
  const workflowAt = () => `${world.base}/projects/MED/workflow`;
  const read = async (person: Person = world.manager) =>
    (await person.get(workflowAt()).expect(200)).body;

  it('starts open, with no moves', async () => {
    const body = await read();
    expect(body.workflow).toBe('open');
    expect(body.moves).toEqual([]);
    expect(body.statuses.map((status: { name: string }) => status.name)).toEqual([
      'To do',
      'In progress',
      'In review',
      'Done',
    ]);
  });

  it('saves a straight line and reads it back', async () => {
    const before = await read();
    const ids = before.statuses.map((status: { id: string }) => status.id);
    const moves = [
      { fromStatusId: ids[0], toStatusId: ids[1] },
      { fromStatusId: ids[1], toStatusId: ids[2] },
      { fromStatusId: ids[2], toStatusId: ids[3], who: 'managers' },
    ];
    const saved = await world.manager
      .put(workflowAt(), { settingsVersion: before.settingsVersion, workflow: 'restricted', moves })
      .expect(200);
    expect(saved.body.workflow).toBe('restricted');
    expect(saved.body.settingsVersion).toBe(before.settingsVersion + 1);
    expect(saved.body.moves).toHaveLength(3);
    expect(saved.body.moves[2]).toMatchObject({ who: 'managers', subtasksDone: false });
    expect((await read()).moves).toHaveLength(3);
  });

  it('keeps the moves when the workflow goes back to open', async () => {
    const before = await read();
    const ids = before.statuses.map((status: { id: string }) => status.id);
    const moves = [{ fromStatusId: ids[0], toStatusId: ids[1] }];
    const first = await world.manager
      .put(workflowAt(), { settingsVersion: before.settingsVersion, workflow: 'restricted', moves })
      .expect(200);
    await world.manager
      .put(workflowAt(), {
        settingsVersion: first.body.settingsVersion,
        workflow: 'open',
        moves,
      })
      .expect(200);
    const after = await read();
    expect(after.workflow).toBe('open');
    expect(after.moves).toHaveLength(1);
    // Open again, so anything goes.
    const issue = await made();
    await changed(issue.key, { statusId: status.Done });
  });

  it('refuses a restricted workflow with no moves', async () => {
    const before = await read();
    const response = await world.manager.put(workflowAt(), {
      settingsVersion: before.settingsVersion,
      workflow: 'restricted',
      moves: [],
    });
    expect(response.status).toBe(400);
  });

  it('refuses the same move twice, and a move that leads to itself', async () => {
    const before = await read();
    const ids = before.statuses.map((status: { id: string }) => status.id);
    const twice = [
      { fromStatusId: ids[0], toStatusId: ids[1] },
      { fromStatusId: ids[0], toStatusId: ids[1] },
    ];
    expect(
      (
        await world.manager.put(workflowAt(), {
          settingsVersion: before.settingsVersion,
          workflow: 'restricted',
          moves: twice,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await world.manager.put(workflowAt(), {
          settingsVersion: before.settingsVersion,
          workflow: 'restricted',
          moves: [{ fromStatusId: ids[0], toStatusId: ids[0] }],
        })
      ).status,
    ).toBe(400);
  });

  it('refuses a status from another project', async () => {
    await world.manager
      .post(`${world.base}/projects`, { name: 'Pharmacy', key: 'PHA' })
      .expect(201);
    const theirs = await world.manager.get(`${world.base}/projects/PHA/workflow`).expect(200);
    const before = await read();
    const response = await world.manager.put(workflowAt(), {
      settingsVersion: before.settingsVersion,
      workflow: 'restricted',
      moves: [{ fromStatusId: null, toStatusId: theirs.body.statuses[0].id }],
    });
    expect(response.status).toBe(400);
  });

  it('refuses the second of two people saving at once, and keeps the first', async () => {
    const before = await read();
    const ids = before.statuses.map((status: { id: string }) => status.id);
    const send = (toStatusId: string) =>
      world.manager.put(workflowAt(), {
        settingsVersion: before.settingsVersion,
        workflow: 'restricted',
        moves: [{ fromStatusId: ids[0], toStatusId }],
      });
    await send(ids[1]).expect(200);
    const second = await send(ids[2]);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('settings_changed');
    expect(second.body.error.details.settingsVersion).toBe(before.settingsVersion + 1);
    // The first save stands.
    const after = await read();
    expect(after.moves).toEqual([
      expect.objectContaining({ fromStatusId: ids[0], toStatusId: ids[1] }),
    ]);
  });

  it('records who changed it, under Details', async () => {
    const before = await read();
    const ids = before.statuses.map((status: { id: string }) => status.id);
    await world.manager
      .put(workflowAt(), {
        settingsVersion: before.settingsVersion,
        workflow: 'restricted',
        moves: [{ fromStatusId: ids[0], toStatusId: ids[1] }],
      })
      .expect(200);
    const { body } = await world.manager
      .get(`${world.base}/projects/MED/activity?kind=details`)
      .expect(200);
    const entry = body.changes.find((row: { action: string }) => row.action === 'workflow.changed');
    expect(entry).toBeTruthy();
    expect(entry.newValue.workflow).toBe('restricted');
    expect(entry.newValue.moves[0]).toMatchObject({ from: 'To do', to: 'In progress' });
  });

  it('refuses the workflow to anyone but a project manager', async () => {
    expect((await world.developer.get(workflowAt())).status).toBe(403);
  });
});

describe('saving the drawing', () => {
  type Status = {
    id: string;
    name: string;
    category: 'todo' | 'active' | 'done';
    x: number | null;
    y: number | null;
    issues: number;
  };
  type SavedMove = {
    name: string | null;
    fromStatusId: string | null;
    toStatusId: string;
    who: string;
    requiredFields: string[];
    subtasksDone: boolean;
  };
  type Settings = {
    settingsVersion: number;
    workflow: 'open' | 'restricted';
    statuses: Status[];
    moves: SavedMove[];
  };
  type Sent = {
    id: string;
    isNew?: boolean;
    name: string;
    category: string;
    x?: number | null;
    y?: number | null;
  };
  type Kept = { moves: unknown[]; statuses: unknown[] };
  type Row = { action: string; oldValue: Kept; newValue: Kept };

  const workflowAt = () => `${world.base}/projects/MED/workflow`;
  const boardAt = () => `${world.base}/projects/MED/board-settings`;
  const read = async () => (await world.manager.get(workflowAt()).expect(200)).body as Settings;

  /** The workflow as it is, ready to change and send back. */
  const asSent = (settings: Settings) => ({
    settingsVersion: settings.settingsVersion,
    workflow: settings.workflow,
    moves: settings.moves as Partial<SavedMove>[],
    statuses: settings.statuses.map(({ issues: _, ...status }): Sent => status),
    removed: [] as { id: string; moveTo: string }[],
  });
  const send = (body: object) => world.manager.put(workflowAt(), body);
  const saved = async (body: object) => {
    const response = await send(body);
    expect(response.status, response.text).toBe(200);
    return response.body as Settings;
  };
  const added = (name: string, category: string, rest: Partial<Sent> = {}): Sent => ({
    id: randomUUID(),
    isNew: true,
    name,
    category,
    ...rest,
  });
  const named = (settings: Settings, name: string) =>
    settings.statuses.find((item) => item.name === name)!;

  /** The board as lists of names: each column, then the statuses in it. */
  const columns = async () => {
    const { body } = await world.manager.get(boardAt()).expect(200);
    const all = body as {
      statuses: { name: string; columnId: string | null }[];
      columns: { id: string; name: string }[];
    };
    return all.columns.map((column) => [
      column.name,
      ...all.statuses.filter((item) => item.columnId === column.id).map((item) => item.name),
    ]);
  };
  /** Gives the board these columns, holding the statuses named, and leaves the rest off it. */
  const shapeBoard = async (wanted: [string, ...string[]][]) => {
    const { body } = await world.manager.get(boardAt()).expect(200);
    const all = body.statuses as { id: string; name: string; category: string }[];
    await world.manager
      .put(boardAt(), {
        settingsVersion: body.settingsVersion,
        statuses: all.map(({ id, name, category }) => ({ id, name, category })),
        columns: wanted.map(([name, ...holds]) => ({
          name,
          statuses: holds.map((held) => all.findIndex((item) => item.name === held)),
        })),
      })
      .expect(200);
  };
  const changes = async () =>
    (await world.manager.get(`${world.base}/projects/MED/activity`).expect(200)).body
      .changes as Row[];

  /** Sends something that must be refused, and proves that nothing at all was written. */
  const refused = async (body: object, says: RegExp) => {
    const before = await contents(world);
    const response = await send(body);
    expect(response.status, response.text).toBe(400);
    expect(response.text).toMatch(says);
    expect(await contents(world)).toEqual(before);
  };

  it('has no places at first, and counts the issues in each status, archived ones too', async () => {
    await made();
    const archived = await made();
    await world.developer.post(`${issueAt(archived.key)}/archive`).expect(200);
    const settings = await read();
    expect(settings.statuses.map(({ x, y, issues }) => [x, y, issues])).toEqual([
      [null, null, 2],
      [null, null, 0],
      [null, null, 0],
      [null, null, 0],
    ]);
  });

  it('keeps the place of each status and the name of each move', async () => {
    const sent = asSent(await read());
    sent.workflow = 'restricted';
    sent.statuses.forEach((item, place) => Object.assign(item, { x: place * 240, y: -16 }));
    // One that was never placed stays that way.
    Object.assign(sent.statuses[3]!, { x: null, y: null });
    sent.moves = [
      { name: 'Start work', fromStatusId: status['To do']!, toStatusId: status['In progress']! },
      { fromStatusId: null, toStatusId: status.Done! },
    ];
    const answer = await saved(sent);
    expect(await read()).toEqual(answer);
    expect(answer.statuses.map(({ x, y }) => [x, y])).toEqual([
      [0, -16],
      [240, -16],
      [480, -16],
      [null, null],
    ]);
    expect(answer.moves.map((move) => move.name)).toEqual(['Start work', null]);
    expect(answer.settingsVersion).toBe(sent.settingsVersion + 1);
  });

  it('leaves the statuses and their places alone when they are not sent', async () => {
    const sent = asSent(await read());
    sent.statuses.forEach((item, place) => Object.assign(item, { x: place * 240, y: 8 }));
    const drawn = await saved(sent);
    const after = await saved({
      settingsVersion: drawn.settingsVersion,
      workflow: 'restricted',
      moves: [{ fromStatusId: status['To do'], toStatusId: status['In progress'] }],
    });
    expect(after.statuses).toEqual(drawn.statuses);
    // Saving the board doesn't lose them either.
    await shapeBoard([['All of it', 'To do', 'In progress', 'In review', 'Done']]);
    expect((await read()).statuses).toEqual(drawn.statuses);
  });

  it('makes a status and a move to it in one save, with an id of its own', async () => {
    const sent = asSent(await read());
    const blocked = added('Blocked', 'active', { x: 80, y: 160 });
    sent.workflow = 'restricted';
    sent.statuses.unshift(blocked);
    sent.moves = [
      { name: 'Wait', fromStatusId: status['To do']!, toStatusId: blocked.id },
      { fromStatusId: blocked.id, toStatusId: status.Done! },
    ];
    const answer = await saved(sent);
    const real = named(answer, 'Blocked');
    expect(real).toMatchObject({ category: 'active', x: 80, y: 160, issues: 0 });
    expect(real.id).not.toBe(blocked.id);
    expect(answer.moves.map((move) => [move.fromStatusId, move.toStatusId])).toEqual([
      [status['To do'], real.id],
      [real.id, status.Done],
    ]);
    expect(answer.settingsVersion).toBe(sent.settingsVersion + 1);
    // The made-up id is nowhere.
    const rows = await asOwner('select id from statuses where id = $1', [blocked.id]);
    expect(rows).toEqual([]);
    // And the move works.
    const issue = await made();
    await changed(issue.key, { statusId: real.id });
    expect(await statusOf(issue.key)).toBe('Blocked');
  });

  describe('where a new status goes on the board', () => {
    const add = async (...statuses: Sent[]) => {
      const sent = asSent(await read());
      sent.statuses.push(...statuses);
      return saved(sent);
    };

    it('after the last column of its category, in a column of its own', async () => {
      const answer = await add(
        added('Shipped', 'done'),
        added('Blocked', 'active'),
        added('Testing', 'active'),
        added('Later', 'todo'),
      );
      expect(await columns()).toEqual([
        ['To do', 'To do'],
        ['Later', 'Later'],
        ['In progress', 'In progress'],
        ['In review', 'In review'],
        ['Blocked', 'Blocked'],
        ['Testing', 'Testing'],
        ['Done', 'Done'],
        ['Shipped', 'Shipped'],
      ]);
      // The order of the statuses follows the columns.
      expect(answer.statuses.map((item) => item.name)).toEqual([
        'To do',
        'Later',
        'In progress',
        'In review',
        'Blocked',
        'Testing',
        'Done',
        'Shipped',
      ]);
    });

    it('after an earlier category when none of its own is on the board', async () => {
      await shapeBoard([
        ['Waiting', 'To do'],
        ['Finished', 'Done'],
      ]);
      await add(added('Blocked', 'active'));
      expect(await columns()).toEqual([
        ['Waiting', 'To do'],
        ['Blocked', 'Blocked'],
        ['Finished', 'Done'],
      ]);
    });

    it('first when nothing of its category or an earlier one is on the board', async () => {
      await shapeBoard([['Finished', 'Done']]);
      const answer = await add(added('Later', 'todo'));
      expect(await columns()).toEqual([
        ['Later', 'Later'],
        ['Finished', 'Done'],
      ]);
      // Statuses that aren't on the board come last, and stay off it.
      expect(answer.statuses.map((item) => item.name)).toEqual([
        'Later',
        'Done',
        'To do',
        'In progress',
        'In review',
      ]);
    });

    it('in the column that already has its name, whatever the capitals', async () => {
      await shapeBoard([
        ['blocked', 'To do'],
        ['Doing', 'In progress', 'In review'],
        ['Done', 'Done'],
      ]);
      await add(added('Blocked', 'active'));
      expect(await columns()).toEqual([
        ['blocked', 'To do', 'Blocked'],
        ['Doing', 'In progress', 'In review'],
        ['Done', 'Done'],
      ]);
    });

    it('in a column that is there when the board is full', async () => {
      const spare = Array.from({ length: 17 }, (_, at): [string] => [`Spare ${at}`]);
      await shapeBoard([
        ['Waiting', 'To do'],
        ['Doing', 'In progress', 'In review'],
        ...spare.slice(0, 16),
        ['Finished'],
        ['Last'],
      ]);
      await add(added('Blocked', 'active'), added('Shipped', 'done'));
      const after = await columns();
      expect(after).toHaveLength(20);
      expect(after[1]).toEqual(['Doing', 'In progress', 'In review', 'Blocked']);
      // No done status is on the board, so it joins the last column.
      expect(after.at(-1)).toEqual(['Last', 'Shipped']);
    });
  });

  it('renames, swaps names and changes a category', async () => {
    const review = await made();
    await changed(review.key, { statusId: status['In review'] });
    const sent = asSent(await read());
    sent.statuses[0]!.name = 'Waiting';
    sent.statuses[1]!.name = 'In review';
    sent.statuses[2]!.name = 'In progress';
    sent.statuses[2]!.category = 'done';
    const answer = await saved(sent);
    expect(answer.statuses.map(({ id, name, category }) => [id, name, category])).toEqual([
      [status['To do'], 'Waiting', 'todo'],
      [status['In progress'], 'In review', 'active'],
      [status['In review'], 'In progress', 'done'],
      [status.Done, 'Done', 'done'],
    ]);
    // It counts as finished now, because its status does.
    const { body } = await world.manager.get(issueAt(review.key)).expect(200);
    expect(body.status.name).toBe('In progress');
    expect(body.completedAt).not.toBeNull();
    // Each column that is only there for one status follows its name.
    expect(await columns()).toEqual([
      ['Waiting', 'Waiting'],
      ['In review', 'In review'],
      ['In progress', 'In progress'],
      ['Done', 'Done'],
    ]);
  });

  it('leaves a column that was shaped by hand as it is', async () => {
    await shapeBoard([
      ['Start', 'To do'],
      ['In progress', 'In progress', 'In review'],
      ['Done', 'Done'],
    ]);
    const sent = asSent(await read());
    named(sent as unknown as Settings, 'To do').name = 'Waiting';
    named(sent as unknown as Settings, 'In progress').name = 'Doing';
    await saved(sent);
    expect(await columns()).toEqual([
      ['Start', 'Waiting'],
      ['In progress', 'Doing', 'In review'],
      ['Done', 'Done'],
    ]);
  });

  it('keeps a column its name when another column has the new one', async () => {
    await shapeBoard([
      ['To do', 'To do'],
      ['QA', 'In progress'],
      ['In review', 'In review'],
      ['Done', 'Done'],
    ]);
    const sent = asSent(await read());
    named(sent as unknown as Settings, 'In review').name = 'QA';
    await saved(sent);
    expect(await columns()).toEqual([
      ['To do', 'To do'],
      ['QA', 'In progress'],
      ['In review', 'QA'],
      ['Done', 'Done'],
    ]);
  });

  it('takes the column of a removed status away, but not one shaped by hand', async () => {
    await shapeBoard([
      ['To do', 'To do'],
      ['Doing', 'In progress'],
      ['In review', 'In review'],
      ['Done', 'Done'],
    ]);
    const sent = asSent(await read());
    const gone = ['In progress', 'In review'].map((name) => status[name]!);
    sent.statuses = sent.statuses.filter((item) => !gone.includes(item.id));
    sent.removed = gone.map((id) => ({ id, moveTo: status['To do']! }));
    sent.moves = [];
    await saved(sent);
    expect(await columns()).toEqual([['To do', 'To do'], ['Doing'], ['Done', 'Done']]);
  });

  it('refuses a hidden character in a name instead of failing', async () => {
    const sent = asSent(await read());
    const move = { fromStatusId: status['To do'], toStatusId: status.Done, name: 'a\0b' };
    expect((await send({ ...sent, moves: [move] })).status).toBe(400);
    sent.statuses[0]!.name = 'a\0b';
    expect((await send(sent)).status).toBe(400);
  });

  it('lets a new status take the name of one that is removed in the same save', async () => {
    const issue = await made();
    await changed(issue.key, { statusId: status['In review'] });
    const sent = asSent(await read());
    const again = '00000000-0000-4000-8000-0000000000aa';
    const gone = sent.statuses.find((item) => item.name === 'In review')!;
    sent.statuses = [
      ...sent.statuses.filter((item) => item !== gone),
      { ...gone, id: again, isNew: true },
    ];
    sent.removed = [{ id: gone.id, moveTo: again }];
    sent.moves = [];
    const answer = await saved(sent);
    const fresh = answer.statuses.find((item) => item.name === 'In review')!;
    expect(fresh.id).not.toBe(gone.id);
    expect(fresh.id).not.toBe(again);
    expect(fresh.issues).toBe(1);
  });

  it('moves the issues of a removed status, and keeps each move in history', async () => {
    const issue = await made();
    const archived = await made();
    for (const { key } of [issue, archived]) {
      await changed(key, { statusId: status['In review'] });
    }
    await world.developer.post(`${issueAt(archived.key)}/archive`).expect(200);
    const sent = asSent(await read());
    sent.workflow = 'restricted';
    sent.statuses = sent.statuses.filter((item) => item.id !== status['In review']);
    sent.removed = [{ id: status['In review']!, moveTo: status.Done! }];
    sent.moves = [{ fromStatusId: status['To do']!, toStatusId: status.Done! }];
    const answer = await saved(sent);
    expect(answer.statuses.map((item) => [item.name, item.issues])).toEqual([
      ['To do', 0],
      ['In progress', 0],
      ['Done', 2],
    ]);
    // The workflow has no move from In review to Done, and wasn't asked.
    expect(await statusOf(issue.key)).toBe('Done');
    const { body } = await world.manager
      .get(`${issueAt(issue.key)}/activity?show=history`)
      .expect(200);
    expect(body.entries[0]).toMatchObject({
      field: 'status',
      oldValue: { name: 'In review' },
      newValue: { name: 'Done' },
      by: { name: 'Manager' },
    });
  });

  it('moves the issues of a removed status into one made by the same save', async () => {
    const issue = await made();
    await changed(issue.key, { statusId: status['In review'] });
    // Removing it takes the moves that used it, and the new ones come in with the same save.
    await saved({
      ...asSent(await read()),
      workflow: 'restricted',
      moves: [{ fromStatusId: status['In progress'], toStatusId: status['In review'] }],
    });
    const sent = asSent(await read());
    const checking = added('Checking', 'active', { x: 8, y: 8 });
    sent.statuses = [...sent.statuses.filter((item) => item.id !== status['In review']), checking];
    sent.removed = [{ id: status['In review']!, moveTo: checking.id }];
    sent.moves = [{ fromStatusId: status['In progress']!, toStatusId: checking.id }];
    const answer = await saved(sent);
    expect(named(answer, 'Checking')).toMatchObject({ issues: 1, x: 8, y: 8 });
    expect(answer.moves.map((move) => move.toStatusId)).toEqual([named(answer, 'Checking').id]);
    expect(await statusOf(issue.key)).toBe('Checking');
  });

  describe('what is refused, changing nothing', () => {
    it('a status that is not here, or belongs to another project or workspace', async () => {
      const other = await createWorld();
      await world.manager
        .post(`${world.base}/projects`, { name: 'Pharmacy', key: 'PHA' })
        .expect(201);
      const inProject = await world.manager.get(`${world.base}/projects/PHA/workflow`).expect(200);
      const elsewhere = await other.manager.get(`${other.base}/projects/MED/workflow`).expect(200);
      const theirs = [inProject.body.statuses[0].id, elsewhere.body.statuses[0].id];
      const sent = asSent(await read());
      for (const id of [randomUUID(), ...theirs]) {
        await refused(
          { ...sent, statuses: [...sent.statuses, { id, name: 'Borrowed', category: 'todo' }] },
          /A status in this project has gone/,
        );
        await refused(
          { ...sent, removed: [{ id, moveTo: status.Done }] },
          /A status you removed has already gone/,
        );
        await refused(
          { ...sent, moves: [{ fromStatusId: null, toStatusId: id }] },
          /Choose statuses in Medicine/,
        );
      }
      // The other workspace is untouched as well.
      const after = await other.manager.get(`${other.base}/projects/MED/workflow`).expect(200);
      expect(after.body).toEqual(elsewhere.body);
    });

    it('a new status with the id of one that exists', async () => {
      const sent = asSent(await read());
      sent.statuses[1]!.isNew = true;
      await refused(sent, /In progress is sent as new, but it is already here/);
    });

    it('a status sent twice', async () => {
      const sent = asSent(await read());
      sent.statuses.push({ ...sent.statuses[1]!, name: 'Again' });
      await refused(sent, /A status is listed twice/);
      const twice = added('One', 'active');
      sent.statuses.splice(4, 1, twice, { ...twice, name: 'Two' });
      await refused(sent, /A status is listed twice/);
    });

    it('a status that is neither kept nor removed, or is both', async () => {
      const sent = asSent(await read());
      await refused(
        { ...sent, statuses: sent.statuses.filter((item) => item.name !== 'In review') },
        /In review is neither kept nor removed/,
      );
      await refused(
        { ...sent, removed: [{ id: status['In review'], moveTo: status.Done }] },
        /A status is both kept and removed/,
      );
    });

    it('issues sent to a status that goes, or a move that uses one', async () => {
      const sent = asSent(await read());
      const statuses = sent.statuses.filter((item) => item.name !== 'In review');
      const id = status['In review'];
      await refused(
        { ...sent, statuses, removed: [{ id, moveTo: id }] },
        /Choose where the issues of a removed status go/,
      );
      await refused(
        {
          ...sent,
          statuses,
          removed: [{ id, moveTo: status.Done }],
          moves: [{ fromStatusId: id, toStatusId: status.Done }],
        },
        /A move still uses In review, which isn't kept/,
      );
    });

    it('two statuses with one name, whatever the capitals', async () => {
      const sent = asSent(await read());
      await refused(
        { ...sent, statuses: [...sent.statuses, added('in REVIEW', 'active')] },
        /Two statuses are called/,
      );
    });

    it('the last To do or Done status going, or changing category', async () => {
      const sent = asSent(await read());
      for (const [name, says] of [
        ['To do', /Keep at least one To do status/],
        ['Done', /Keep at least one Done status/],
      ] as const) {
        await refused(
          {
            ...sent,
            statuses: sent.statuses.filter((item) => item.name !== name),
            removed: [{ id: status[name], moveTo: status['In progress'] }],
          },
          says,
        );
        await refused(
          {
            ...sent,
            statuses: sent.statuses.map((item) =>
              item.name === name ? { ...item, category: 'active' } : item,
            ),
          },
          says,
        );
      }
    });

    it('half a place', async () => {
      const sent = asSent(await read());
      sent.statuses[0]!.x = 40;
      await refused(sent, /needs both x and y/);
    });

    it('removing a status without sending the rest', async () => {
      const { statuses: _, ...sent } = asSent(await read());
      await refused(
        { ...sent, removed: [{ id: status['In review'], moveTo: status.Done }] },
        /Send every status when you remove one/,
      );
    });
  });

  it('lets only one of two people save, and keeps all of theirs', async () => {
    const sent = asSent(await read());
    const with_ = (name: string) => {
      const mine = added(name, 'active');
      return {
        ...sent,
        workflow: 'restricted',
        statuses: [...sent.statuses, mine],
        moves: [{ name, fromStatusId: null, toStatusId: mine.id }],
      };
    };
    const answers = await Promise.all([send(with_('Blocked')), send(with_('Testing'))]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(answers.find((answer) => answer.status === 409)!.body.error.code).toBe(
      'settings_changed',
    );
    const after = await read();
    expect(after).toEqual(answers.find((answer) => answer.status === 200)!.body);
    expect(after.statuses).toHaveLength(5);
    expect(after.settingsVersion).toBe(sent.settingsVersion + 1);
  });

  it('refuses the board to someone who saw it before the drawing was saved', async () => {
    const { body: board } = await world.manager.get(boardAt()).expect(200);
    await saved(asSent(await read()));
    const late = await world.manager.put(boardAt(), {
      settingsVersion: board.settingsVersion,
      statuses: board.statuses,
      columns: [],
    });
    expect(late.status).toBe(409);
  });

  describe('history', () => {
    it('says only that the drawing changed when nothing but places did', async () => {
      const sent = asSent(await read());
      sent.statuses[0]!.x = 12_345;
      sent.statuses[0]!.y = 54_321;
      await saved(sent);
      const rows = await changes();
      expect(rows[0]!.action).toBe('workflow.changed');
      expect(rows[0]!.newValue).toEqual({ workflow: 'open', moves: [], arranged: true });
      expect(JSON.stringify(rows)).not.toMatch(/12345|54321/);
      expect(rows.some((row) => row.action === 'board.changed')).toBe(false);
    });

    it('does not say so when anything else changed, or nothing did', async () => {
      await saved(asSent(await read()));
      expect((await changes())[0]!.newValue).not.toHaveProperty('arranged');

      const sent = asSent(await read());
      Object.assign(sent.statuses[0]!, { x: 8, y: 8 });
      sent.moves = [{ fromStatusId: null, toStatusId: status.Done! }];
      await saved(sent);
      expect((await changes())[0]!.newValue).not.toHaveProperty('arranged');

      const again = asSent(await read());
      Object.assign(again.statuses[0]!, { x: 16, y: 8, name: 'Waiting' });
      await saved(again);
      const rows = (await changes()).slice(0, 2);
      expect(rows.map((row) => row.action).sort()).toEqual(['board.changed', 'workflow.changed']);
      expect(rows.some((row) => 'arranged' in row.newValue)).toBe(false);
    });

    it('keeps the names of moves, and the names statuses had at the time', async () => {
      const first = asSent(await read());
      first.workflow = 'restricted';
      first.moves = [{ name: 'Start', fromStatusId: status['To do']!, toStatusId: status.Done! }];
      await saved(first);
      const second = asSent(await read());
      const shipped = added('Shipped', 'done');
      second.statuses[0]!.name = 'Waiting';
      second.statuses.push(shipped);
      second.moves = [{ name: 'Ship it', fromStatusId: status['To do']!, toStatusId: shipped.id }];
      await saved(second);
      const rows = await changes();
      const row = rows.find((item) => item.action === 'workflow.changed')!;
      expect(row.oldValue.moves).toEqual([
        expect.objectContaining({ name: 'Start', from: 'To do', to: 'Done' }),
      ]);
      expect(row.newValue.moves).toEqual([
        expect.objectContaining({ name: 'Ship it', from: 'Waiting', to: 'Shipped' }),
      ]);
      const board = rows.find((item) => item.action === 'board.changed')!;
      expect(board.newValue).toMatchObject({ issuesMoved: 0 });
      expect(board.newValue.statuses).toContainEqual({ name: 'Shipped', category: 'done' });
    });
  });
});

describe('removing a status that moves use', () => {
  it('takes its moves with it, and leaves the rest', async () => {
    const workflowAt = `${world.base}/projects/MED/workflow`;
    const boardAt = `${world.base}/projects/MED/board-settings`;
    const start = (await world.manager.get(workflowAt).expect(200)).body;
    await world.manager
      .put(workflowAt, {
        settingsVersion: start.settingsVersion,
        workflow: 'restricted',
        moves: [
          { fromStatusId: status['To do'], toStatusId: status['In progress'] },
          { fromStatusId: status['In progress'], toStatusId: status['In review'] },
          { fromStatusId: null, toStatusId: status['In review'] },
          { fromStatusId: status['In review'], toStatusId: status.Done },
        ],
      })
      .expect(200);

    // In review goes, and its issues move to Done.
    const board = (await world.manager.get(boardAt).expect(200)).body;
    const kept = (board.statuses as { id: string; name: string; category: string }[]).filter(
      (item) => item.name !== 'In review',
    );
    const places = Object.fromEntries(kept.map((item, place) => [item.name, place]));
    await world.manager
      .put(boardAt, {
        settingsVersion: board.settingsVersion,
        statuses: kept.map(({ id, name, category }) => ({ id, name, category })),
        columns: (
          board.columns as {
            id: string;
            name: string;
            minCards: number | null;
            maxCards: number | null;
          }[]
        ).map((column) => ({
          ...column,
          statuses: kept.flatMap((item, place) =>
            (board.statuses as { id: string; columnId: string | null }[]).find(
              (status) => status.id === item.id,
            )?.columnId === column.id
              ? [place]
              : [],
          ),
        })),
        removed: [{ id: status['In review'], moveTo: places.Done }],
      })
      .expect(200);

    const after = (await world.manager.get(workflowAt).expect(200)).body;
    expect(after.moves).toEqual([
      expect.objectContaining({ fromStatusId: status['To do'], toStatusId: status['In progress'] }),
    ]);
    // The workflow still works with what is left.
    const issue = await made();
    await changed(issue.key, { statusId: status['In progress'] });
  });
});

describe('what the screens are told', () => {
  it('lists where an issue may go, and why not where it may not', async () => {
    await restrict(
      { from: status['To do'], to: status['In progress']! },
      { from: status['To do'], to: status.Done!, who: 'managers' },
      { from: status['To do'], to: status['In review']!, fields: ['points'] },
    );
    const issue = await made();
    const { body } = await world.developer.get(issueAt(issue.key)).expect(200);
    const by = Object.fromEntries(
      (body.moves as { statusId: string; reason: string | null; short: string | null }[]).map(
        (move) => [move.statusId, move],
      ),
    );
    expect(by[status['In progress']!]).toMatchObject({ allowed: true, reason: null, why: null });
    expect(by[status.Done!]).toMatchObject({ allowed: false, why: 'not_you' });
    expect(by[status['In review']!]).toMatchObject({ allowed: false, why: 'not_ready' });
    expect(by[status['In review']!]!.reason).toContain('set its story points');
    expect(by[status['In review']!]!.short).toBe('Needs its story points');
    expect(by[status.Done!]!.short).toBe('Project managers only');
    expect(by[status['In progress']!]!.short).toBe(null);
    // The status it is already in isn't offered.
    expect(by[status['To do']!]).toBeUndefined();
  });

  it('allows everything while the workflow is open', async () => {
    const issue = await made();
    const { body } = await world.developer.get(issueAt(issue.key)).expect(200);
    expect(body.moves).toHaveLength(3);
    expect((body.moves as { allowed: boolean }[]).every((move) => move.allowed)).toBe(true);
  });

  it('gives the name of the move that applies, and none while the workflow is open', async () => {
    await restrict(
      { name: 'Start work', from: status['To do'], to: status['In progress']! },
      { name: 'Finish', from: null, to: status.Done! },
      // The exact move wins, so its empty name does too.
      { name: 'Ask for a review', from: null, to: status['In review']! },
      { from: status['To do'], to: status['In review']! },
    );
    const issue = await made();
    const names = async () => {
      const { body } = await world.developer.get(issueAt(issue.key)).expect(200);
      return Object.fromEntries(
        (body.moves as { name: string; move: string | null }[]).map((row) => [row.name, row.move]),
      );
    };
    expect(await names()).toEqual({
      'In progress': 'Start work',
      'In review': null,
      Done: 'Finish',
    });
    await changed(issue.key, { statusId: status['In progress'] });
    // Nothing leads back to To do, so there is no name to give.
    expect(await names()).toEqual({
      'To do': null,
      'In review': 'Ask for a review',
      Done: 'Finish',
    });
    await asOwner(`update projects set workflow = 'open' where id = $1`, [world.projectId]);
    expect(Object.values(await names())).toEqual([null, null, null]);
  });

  it('answers a project manager differently from a developer', async () => {
    await restrict({ from: status['To do'], to: status.Done!, who: 'managers' });
    const issue = await made();
    const look = async (person: Person) =>
      (await person.get(issueAt(issue.key)).expect(200)).body.moves.find(
        (move: { statusId: string }) => move.statusId === status.Done,
      );
    expect((await look(world.developer)).allowed).toBe(false);
    expect((await look(world.manager)).allowed).toBe(true);
  });

  it('tells the board which moves the workflow allows', async () => {
    await restrict(
      { from: status['To do'], to: status['In progress']! },
      { from: null, to: status.Done! },
    );
    const { body } = await world.developer.get(`${world.base}/projects/MED/board`).expect(200);
    expect(body.workflow).toBe('restricted');
    const from = Object.fromEntries(
      (body.moves as { fromStatusId: string; toStatusIds: string[] }[]).map((row) => [
        row.fromStatusId,
        row.toStatusIds,
      ]),
    );
    expect(new Set(from[status['To do']!])).toEqual(new Set([status['In progress'], status.Done]));
    expect(from[status['In progress']!]).toEqual([status.Done]);
    expect(from[status.Done!]).toEqual([]);
  });

  it('says nothing about moves while the workflow is open', async () => {
    const { body } = await world.developer.get(`${world.base}/projects/MED/board`).expect(200);
    expect(body.workflow).toBe('open');
    expect(body.moves).toEqual([]);
  });
});

describe('what Claude is told', () => {
  let claude: Awaited<ReturnType<typeof claudeOf>>;
  let claudeManager: Awaited<ReturnType<typeof claudeOf>>;
  beforeEach(async () => {
    [claude, claudeManager] = await Promise.all([
      claudeOf(world.developer, world),
      claudeOf(world.manager, world),
    ]);
  });

  it('lists where an issue may go now', async () => {
    await restrict(
      { from: status['To do'], to: status['In progress']! },
      { from: status['To do'], to: status.Done!, who: 'managers' },
    );
    const issue = await made();
    const mine = await claude.ok('get_issue', { key: issue.key });
    expect(mine.allowed_moves).toEqual(['In progress']);
    const theirs = await claudeManager.ok('get_issue', { key: issue.key });
    expect(theirs.allowed_moves).toEqual(['In progress', 'Done']);
  });

  it('lists every other status while the workflow is open', async () => {
    const issue = await made();
    const read = await claude.ok('get_issue', { key: issue.key });
    expect(read.allowed_moves).toEqual(['In progress', 'In review', 'Done']);
  });

  it('describes the workflow in get_project, and says nothing while it is open', async () => {
    const open = await claude.ok('get_project', { project: 'MED' });
    expect(open.workflow).toBe(null);

    await restrict(
      { name: 'Start work', from: status['To do'], to: status['In progress']! },
      { from: null, to: status.Done!, who: 'managers', fields: ['points'], subtasks: true },
    );
    const read = await claude.ok('get_project', { project: 'MED' });
    expect(read.workflow).toEqual([
      {
        name: 'Start work',
        from: 'To do',
        to: 'In progress',
        who: 'anyone',
        must_be_filled_in: [],
        subtasks_done: false,
      },
      {
        name: null,
        from: 'Any status',
        to: 'Done',
        who: 'managers',
        must_be_filled_in: ['points'],
        subtasks_done: true,
      },
    ]);
  });

  it('asks the person for the points instead of choosing them', async () => {
    await restrict({ from: status['To do'], to: status.Done!, fields: ['points'] });
    const issue = await made();
    const answer = await claude.use('update_issues', {
      keys: [issue.key],
      changes: { status: 'Done' },
    });
    expect(answer.error).toBe(
      `Before ${issue.key} can go to Done, set its story points.\n` +
        "Ask the person for its story points. Don't choose it yourself.",
    );
    // Nothing was changed, and the points are still empty.
    const read = await claude.ok('get_issue', { key: issue.key });
    expect(read.status).toBe('To do');
    expect(read.points).toBe(null);
  });

  it('asks for everything a move needs at once', async () => {
    await restrict({
      from: status['To do'],
      to: status.Done!,
      fields: ['points', 'due'],
      subtasks: true,
    });
    const parent = await made({ title: 'Parent' });
    const child = await made({ type: 'subtask', title: 'One', parent: parent.key });
    const answer = await claude.use('update_issues', {
      keys: [parent.key],
      changes: { status: 'Done' },
    });
    expect(answer.error).toBe(
      `Before ${parent.key} can go to Done, set its story points and a due date and finish 1 subtask (${child.key}).\n` +
        "Ask the person for its story points and a due date. Don't choose them yourself.",
    );
  });

  it('says who may make a move it is refused', async () => {
    await restrict({ from: status['To do'], to: status.Done!, who: 'managers' });
    const issue = await made();
    const answer = await claude.use('update_issues', {
      keys: [issue.key],
      changes: { status: 'Done' },
    });
    expect(answer.error).toContain('role of project manager');
  });

  it('says where an issue can go when the move is not in the workflow', async () => {
    await restrict({ from: status['To do'], to: status['In progress']! });
    const issue = await made();
    const answer = await claude.use('update_issues', {
      keys: [issue.key],
      changes: { status: 'Done' },
    });
    expect(answer.error).toBe(
      `${issue.key} can't go from To do to Done. From To do it can go to: In progress.`,
    );
  });

  it('changes none of a batch when one move is refused', async () => {
    await restrict(
      { from: status['To do'], to: status['In progress']! },
      { from: status['In progress'], to: status['In review']! },
    );
    const waiting = await made({ title: 'Waiting' });
    const started = await made({ title: 'Started' });
    await claude.ok('update_issues', {
      keys: [started.key],
      changes: { status: 'In progress' },
    });
    // Started could go to In review; Waiting could not, so neither does.
    const answer = await claude.use('update_issues', {
      keys: [started.key, waiting.key],
      changes: { status: 'In review' },
    });
    expect(answer.error).toContain(`${waiting.key} can't go from To do to In review`);
    expect(await statusOf(started.key)).toBe('In progress');
    expect(await statusOf(waiting.key)).toBe('To do');
  });
});

describe('the phase is done when', () => {
  it('the same refused move gives the same answer everywhere', async () => {
    await restrict({ from: status['To do'], to: status['In progress']! });
    const issue = await made();
    const claude = await claudeOf(world.developer, world);
    const sentence = `${issue.key} can't go from To do to Done. From To do it can go to: In progress.`;

    // The issue page.
    const changed = await change(issue.key, { statusId: status.Done });
    expect(changed.status).toBe(409);
    expect(changed.body.error.message).toBe(sentence);
    // The board.
    const moved = await moveTo(issue.key, status.Done!);
    expect(moved.status).toBe(409);
    expect(moved.body.error.message).toBe(sentence);
    // A batch, and Claude, which are the same road.
    const batch = await claude.use('update_issues', {
      keys: [issue.key],
      changes: { status: 'Done' },
    });
    expect(batch.error).toBe(sentence);
  });

  it('a project with an open workflow behaves as it did', async () => {
    // No restrict() here: the project is as it was created.
    const issue = await made();
    for (const to of [status['In review'], status.Done, status['To do']]) {
      await changed(issue.key, { statusId: to });
    }
    expect(await statusOf(issue.key)).toBe('To do');
    const straight = await create({ statusId: status.Done });
    expect(straight.status).toBe(201);
    const { body } = await world.developer.get(`${world.base}/projects/MED/board`).expect(200);
    expect(body.workflow).toBe('open');
    expect(body.moves).toEqual([]);
  });
});
