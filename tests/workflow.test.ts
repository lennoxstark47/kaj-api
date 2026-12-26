import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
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
         (workspace_id, project_id, from_status_id, to_status_id, who, required_fields, subtasks_done)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        world.workspaceId,
        world.projectId,
        move.from === undefined ? null : move.from,
        move.to,
        move.who ?? 'anyone',
        move.fields ?? [],
        move.subtasks ?? false,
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
    { field: 'points', says: 'its points', fill: () => ({ points: 3 }) },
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
      `Before ${issue.key} can go to In progress, set its points, a due date and a description.`,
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
      `Before ${parent.key} can go to Done, set its points and finish 1 subtask (${one.key}).`,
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
    expect(by[status['In review']!]!.reason).toContain('set its points');
    expect(by[status['In review']!]!.short).toBe('Needs its points');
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
      { from: status['To do'], to: status['In progress']! },
      { from: null, to: status.Done!, who: 'managers', fields: ['points'], subtasks: true },
    );
    const read = await claude.ok('get_project', { project: 'MED' });
    expect(read.workflow).toEqual([
      {
        from: 'To do',
        to: 'In progress',
        who: 'anyone',
        must_be_filled_in: [],
        subtasks_done: false,
      },
      {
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
      `Before ${issue.key} can go to Done, set its points.\n` +
        "Ask the person for its points. Don't choose it yourself.",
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
      `Before ${parent.key} can go to Done, set its points and a due date and finish 1 subtask (${child.key}).\n` +
        "Ask the person for its points and a due date. Don't choose them yourself.",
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
