import { claudeOf, send } from './helpers/claude.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as activityService from '../src/services/activity.js';
import { asOwner, createWorld, type Person, type World } from './helpers/world.js';

type Issue = {
  key: string;
  version: number;
  status: { id: string; name: string; category: string };
  completedAt: string | null;
  [field: string]: unknown;
};
let world: World;
let statuses: Record<string, string>;
beforeAll(async () => {
  world = await createWorld();
  statuses = await statusesOf(world);
});

async function statusesOf(w: World) {
  const { body } = await w.manager.get(`${w.base}/projects/MED`);
  return Object.fromEntries(
    body.statuses.map((s: { name: string; id: string }) => [s.name, s.id]),
  ) as Record<string, string>;
}
const at = (key: string, w = world) => `${w.base}/issues/${key}`;
const create = async (fields: object = {}, w = world): Promise<Issue> =>
  (
    await w.developer
      .post(`${w.base}/issues`, { project: 'MED', type: 'task', title: 'A task', ...fields })
      .expect(201)
  ).body;
const read = async (key: string, w = world): Promise<Issue> =>
  (await w.viewer.get(at(key, w)).expect(200)).body;
const update = async (issue: Issue, fields: object, who: Person = world.developer) =>
  who.patch(at(issue.key), { version: (await read(issue.key)).version, ...fields });
const history = async (key: string, w = world) =>
  (await w.viewer.get(`${at(key, w)}/activity?show=history&limit=500`).expect(200)).body.entries;
const boardKeys = async (w = world, query = '') => {
  const { body } = await w.viewer.get(`${w.base}/projects/MED/board${query}`).expect(200);
  return Object.fromEntries(
    body.columns.map((c: { name: string; issues: { key: string }[] }) => [
      c.name,
      c.issues.map((i) => i.key),
    ]),
  ) as Record<string, string[]>;
};

describe('issue numbers', () => {
  it('never repeat when 50 are created at once', async () => {
    const own = await createWorld();
    const made = await Promise.all(
      Array.from({ length: 50 }, (_, i) => create({ title: `Issue ${i}` }, own)),
    );
    const numbers = made.map((issue) => Number(issue.key.split('-')[1])).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect((await boardKeys(own))['To do']).toHaveLength(50);
  });

  it('are not used up by a refused issue, and are not reused after archiving', async () => {
    const first = await create();
    await world.developer
      .post(`${world.base}/issues`, { project: 'MED', type: 'subtask', title: 'No parent' })
      .expect(400);
    await world.developer.post(`${at(first.key)}/archive`).expect(200);
    const next = await create();
    expect(Number(next.key.split('-')[1])).toBe(Number(first.key.split('-')[1]) + 1);
  });

  it('can be written in any case, and nonsense is not found', async () => {
    const { key } = await create();
    expect((await read(key.toLowerCase())).key).toBe(key);
    for (const bad of ['MED-0', 'MED-01', 'MED', 'MED-99999', 'MED-9999999999999', '%00', "'"]) {
      await world.manager.get(at(bad)).expect(404);
    }
  });
});

describe('nesting', () => {
  // Rows: the child. Columns: the parent. From "Issues" in the requirements.
  const allowed: Record<string, Record<string, boolean>> = {
    epic: { none: true, epic: false, story: false, task: false, bug: false, subtask: false },
    story: { none: true, epic: true, story: false, task: false, bug: false, subtask: false },
    task: { none: true, epic: true, story: false, task: false, bug: false, subtask: false },
    bug: { none: true, epic: true, story: false, task: false, bug: false, subtask: false },
    subtask: { none: false, epic: false, story: true, task: true, bug: true, subtask: false },
  };
  const parents: Record<string, string | null> = { none: null };
  beforeAll(async () => {
    for (const type of ['epic', 'story', 'task', 'bug'])
      parents[type] = (await create({ type })).key;
    parents.subtask = (await create({ type: 'subtask', parent: parents.story })).key;
  });

  const cases = Object.entries(allowed).flatMap(([child, row]) =>
    Object.entries(row).map(([parent, ok]) => [child, parent, ok] as const),
  );
  it.each(cases)('a new %s in %s: %s', async (type, parent, ok) => {
    const response = await world.developer.post(`${world.base}/issues`, {
      project: 'MED',
      type,
      title: 'Nested',
      parent: parents[parent],
    });
    expect(response.status, response.text).toBe(ok ? 201 : 400);
    if (!ok) expect(response.body.error.details.fields).toHaveProperty('parent');
  });

  it.each(cases)('changing an issue to %s in %s: %s', async (type, parent, ok) => {
    const issue = await create();
    const response = await update(issue, { type, parent: parents[parent] });
    expect(response.status, response.text).toBe(ok ? 200 : 400);
    if (!ok) expect((await read(issue.key)).version).toBe(issue.version);
  });

  it('is kept when a parent changes type', async () => {
    const epic = await create({ type: 'epic' });
    await create({ parent: epic.key });
    expect((await update(epic, { type: 'story' })).status).toBe(400);
    const story = await create({ type: 'story' });
    await create({ type: 'subtask', parent: story.key });
    expect((await update(story, { type: 'epic' })).status).toBe(400);
    expect((await update(story, { type: 'bug' })).status).toBe(200);
  });

  it("can't make an issue its own parent", async () => {
    const epic = await create({ type: 'epic' });
    expect((await update(epic, { parent: epic.key })).status).toBe(400);
  });

  it('holds when a parent and a child change at the same moment', async () => {
    for (let i = 0; i < 5; i += 1) {
      const parent = await create({ type: 'epic' });
      const child = await create();
      await Promise.all([update(parent, { type: 'task' }), update(child, { parent: parent.key })]);
      const [p, c] = [await read(parent.key), await read(child.key)];
      expect(p.type === 'epic' || c.parent === null).toBe(true);
    }
  });
});

describe('subtasks created with their issue', () => {
  const three = ['Give the money back', 'Show it in the history', 'Tell the pharmacy'];
  const withThree = {
    project: 'MED',
    type: 'story',
    title: 'Refunds',
    subtasks: three.map((title) => ({ title })),
  };
  /** Everything creating could leave behind. */
  const everything = (own: World) =>
    asOwner(
      `select (select json_agg(i order by number) from issues i where project_id = $1) i,
        (select next_issue_number from projects where id = $1) n,
        (select json_agg(l) from labels l where project_id = $1) l,
        (select count(*) from activity where project_id = $1) a`,
      [own.projectId],
    );

  it('come with it, in order, each with its own history', async () => {
    const own = await createWorld();
    const story = await create({ ...withThree, assigneeId: own.developer.id }, own);
    expect(story.key).toBe('MED-1');
    expect(story.children).toMatchObject(
      three.map((title, index) => ({
        key: `MED-${index + 2}`,
        type: 'subtask',
        title,
        status: { name: 'To do' },
        assignee: null,
      })),
    );
    expect(await read('MED-3', own)).toMatchObject({ parent: { key: 'MED-1' } });
    for (const key of ['MED-1', 'MED-4']) {
      expect(await history(key, own)).toMatchObject([{ action: 'issue.created' }]);
    }
  });

  it('are created or nothing is, when one of them fails halfway', async () => {
    const own = await createWorld();
    await create({ title: 'Kept' }, own);
    const before = await everything(own);
    const { record } = activityService;
    const failing = vi.spyOn(activityService, 'record').mockImplementation((tx, ctx, change) => {
      const { title } = (change.newValue ?? {}) as { title?: string };
      if (title === three[2]) throw new Error('the last one failed');
      return record(tx, ctx, change);
    });
    try {
      const path = `${own.base}/issues`;
      await own.developer.post(path, { ...withThree, labels: ['lost'] }).expect(500);
      expect(failing.mock.calls.length).toBe(4);
    } finally {
      failing.mockRestore();
    }
    expect(await everything(own)).toEqual(before);
    expect((await create({}, own)).key).toBe('MED-2');
  });

  it('leave nothing behind when they are refused', async () => {
    const own = await createWorld();
    const before = await everything(own);
    const send = (who: Person, fields: object) =>
      who.post(`${own.base}/issues`, { ...withThree, ...fields });
    for (const [fields, field] of [
      [{ subtasks: [{ title: 'Fine' }, { title: '   ' }] }, 'subtasks.1.title'],
      [{ subtasks: [{ title: 'x'.repeat(256) }] }, 'subtasks.0.title'],
      [{ subtasks: Array.from({ length: 21 }, () => ({ title: 'One' })) }, 'subtasks'],
      [{ type: 'epic' }, 'subtasks'],
    ] as const) {
      const { body } = await send(own.developer, fields).expect(400);
      expect(Object.keys(body.error.details.fields), JSON.stringify(body)).toEqual([field]);
    }
    await send(own.viewer, {}).expect(403);
    // Someone in another workspace can't know that this one exists.
    await send(world.developer, {}).expect(404);
    expect(await everything(own)).toEqual(before);
  });

  it('may be none', async () => {
    expect((await create({ subtasks: [] })).children).toEqual([]);
    await create({ type: 'epic', subtasks: [] });
  });
});

describe('fields', () => {
  it('stay inside the project: another project, its people and its statuses are refused', async () => {
    const key = `O${Date.now().toString(36).toUpperCase().slice(-6)}`;
    const other = await world.manager.post(`${world.base}/projects`, { name: 'Other', key });
    const epic = await world.manager.post(`${world.base}/issues`, {
      project: key,
      type: 'epic',
      title: 'Secret epic',
    });
    const issue = await create();
    for (const [field, value] of [
      ['parent', epic.body.key],
      ['parent', 'NOPE-1'],
      ['statusId', other.body.statuses[0].id],
      ['assigneeId', world.member.id], // in the workspace, not in the project
    ]) {
      const response = await update(issue, { [field]: value });
      expect(response.status, field).toBe(400);
      expect(response.text).not.toContain('Secret');
    }
  });

  it('are kept exactly, in Bangla too', async () => {
    const issue = await create({
      type: 'bug',
      title: '  প্যাকিং স্লিপে   বাংলা ঠিকানা কেটে যায় ',
      description: '**ধাপ**\n\n1. অর্ডার খুলুন',
      priority: 'high',
      points: 3,
      dueOn: '2026-12-29',
      assigneeId: world.manager.id,
      labels: ['ঠিকানা', 'Orders', 'orders'],
    });
    expect(issue).toMatchObject({
      title: 'প্যাকিং স্লিপে বাংলা ঠিকানা কেটে যায়',
      description: '**ধাপ**\n\n1. অর্ডার খুলুন',
      priority: 'high',
      points: 3,
      dueOn: '2026-12-29',
      assignee: { id: world.manager.id, name: 'Manager' },
      reporter: { id: world.developer.id },
      status: { name: 'To do' },
      version: 1,
    });
    expect(issue.labels).toHaveLength(2);
  });

  it.each([
    { title: ' ' },
    { title: 'x'.repeat(256) },
    { title: 'a\0b' },
    { points: -1 },
    { points: 1.5 },
    { dueOn: '2026-02-30' },
    { priority: 'huge' },
    { labels: [''] },
  ])('refuses %j', async (fields) => {
    expect((await update(await create(), fields)).status).toBe(400);
  });

  it('share labels across the project, whatever the capitals', async () => {
    const a = await create({ labels: ['Pharmacy'] });
    const b = await create({ labels: ['pharmacy'] });
    expect([a.labels, b.labels]).toEqual([['Pharmacy'], ['Pharmacy']]);
  });
});

describe('finishing', () => {
  it('sets the date, keeps it between done statuses, and clears it on reopening', async () => {
    const issue = await create();
    expect(issue.completedAt).toBeNull();
    const done = (await update(issue, { statusId: statuses.Done })).body;
    expect(done.completedAt).not.toBeNull();
    const reopened = await world.developer.post(`${at(issue.key)}/move`, {
      version: done.version,
      statusId: statuses['In review'],
    });
    expect(reopened.body.completedAt).toBeNull();
    expect((await create({ statusId: statuses.Done })).completedAt).not.toBeNull();
  });

  it('takes an issue off the open count, and off the board after 14 days', async () => {
    const own = await createWorld();
    const s = await statusesOf(own);
    const open = async () => (await own.viewer.get(`${own.base}/projects`)).body[0].openIssues;
    const task = await create({ statusId: s.Done }, own);
    await create({}, own);
    await create({ type: 'epic' }, own);
    expect(await open()).toBe(1);
    expect((await boardKeys(own)).Done).toEqual([task.key]);
    await asOwner(
      `update issues set completed_at = now() - interval '15 days' where project_id = $1 and number = 1`,
      [own.projectId],
    );
    expect((await boardKeys(own)).Done).toEqual([]);
  });
});

describe('versions', () => {
  it('refuse an old one, and send the current issue', async () => {
    const issue = await create({ title: 'First' });
    await update(issue, { title: 'Second' }).then((r) => expect(r.status).toBe(200));
    for (const response of [
      await world.manager.patch(at(issue.key), { version: 1, title: 'Third' }),
      await world.manager.post(`${at(issue.key)}/move`, { version: 1, statusId: statuses.Done }),
    ]) {
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('version_conflict');
      expect(response.body.error.message).toBe(
        `${issue.key} changed while you were editing. Review the new version, then save again.`,
      );
      expect(response.body.error.details.issue).toMatchObject({ title: 'Second', version: 2 });
    }
    expect((await read(issue.key)).title).toBe('Second');
  });

  it('let only one of two simultaneous changes through', async () => {
    const issue = await create();
    const both = await Promise.all(
      ['One', 'Two'].map((title) =>
        world.developer.patch(at(issue.key), { version: issue.version, title }),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('stay the same when nothing changes or only the order does', async () => {
    const [first, issue] = [await create(), await create({ title: 'Same' })];
    expect((await update(issue, { title: 'Same', labels: [] })).body.version).toBe(1);
    const moved = await world.developer.post(`${at(issue.key)}/move`, {
      version: 1,
      statusId: issue.status.id,
      before: first.key,
    });
    expect(moved.body.version).toBe(1);
  });

  it('are required', async () => {
    const { key } = await create();
    await world.developer.patch(at(key), { title: 'X' }).expect(400);
  });
});

describe('order', () => {
  it('follows every move, and matches a list kept by hand', async () => {
    const own = await createWorld();
    const s = await statusesOf(own);
    const expected: string[] = [];
    for (let i = 0; i < 6; i += 1) expected.push((await create({}, own)).key);
    const move = async (key: string, place: { after?: string; before?: string }) => {
      const { version } = await read(key, own);
      await own.developer
        .post(`${at(key, own)}/move`, { version, statusId: s['To do'], ...place })
        .expect(200);
      expected.splice(expected.indexOf(key), 1);
      const index = expected.indexOf((place.after ?? place.before)!) + (place.after ? 1 : 0);
      expected.splice(index, 0, key);
      expect((await boardKeys(own))['To do']).toEqual(expected);
    };
    await move('MED-6', { before: 'MED-1' });
    await move('MED-1', { after: 'MED-5' });
    await move('MED-3', { after: 'MED-6' });
    // Always into the same gap, which makes the ranks longer.
    for (let i = 0; i < 20; i += 1) await move(expected[2]!, { after: expected[0]! });
  });

  it('is still unique when several cards land in one place at once', async () => {
    const own = await createWorld();
    const s = await statusesOf(own);
    for (let i = 0; i < 6; i += 1) await create({}, own);
    const moves = await Promise.all(
      [2, 3, 4, 5, 6].map((n) =>
        own.developer.post(`${at(`MED-${n}`, own)}/move`, {
          version: 1,
          statusId: s['In progress'],
          before: 'MED-1',
        }),
      ),
    );
    expect(moves.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect((await boardKeys(own))['In progress']).toHaveLength(5);
  });

  it('leaves epics and subtasks off the board unless asked', async () => {
    const own = await createWorld();
    await create({ type: 'epic' }, own);
    await create({ parent: 'MED-1' }, own);
    await create({ type: 'subtask', parent: 'MED-2' }, own);
    expect((await boardKeys(own))['To do']).toEqual(['MED-2']);
    expect((await boardKeys(own, '?types=epic,subtask'))['To do']).toEqual(['MED-1', 'MED-3']);
    await own.viewer.get(`${own.base}/projects/MED/board?types=everything`).expect(400);
    const { body } = await own.viewer.get(`${own.base}/projects/MED/board`);
    expect(body.columns[0].issues[0]).toMatchObject({
      parent: { key: 'MED-1' },
      subtasks: { done: 0, total: 1 },
      comments: 0,
    });
  });
});

describe('archiving', () => {
  it('hides an issue with its open subtasks, and restores exactly those', async () => {
    const story = await create({ type: 'story' });
    const [early, late] = [
      await create({ type: 'subtask', parent: story.key }),
      await create({ type: 'subtask', parent: story.key }),
    ];
    await world.developer.post(`${at(early.key)}/archive`).expect(200);
    await world.developer.post(`${at(story.key)}/archive`).expect(200);
    expect((await boardKeys())['To do']).not.toContain(story.key);
    expect((await read(late.key)).archived).toBe(true);
    await world.developer.post(`${at(late.key)}/restore`).expect(409);
    await world.developer.post(`${at(story.key)}/restore`).expect(200);
    expect((await boardKeys())['To do']).toContain(story.key);
    expect((await read(late.key)).archived).toBe(false);
    expect((await read(early.key)).archived).toBe(true);
    const actions = (await history(story.key)).map((e: { action: string }) => e.action);
    expect(actions).toEqual(['issue.restored', 'issue.archived', 'issue.created']);
  });

  it('closes an issue to changes, comments and new subtasks', async () => {
    const story = await create({ type: 'story' });
    await world.developer.post(`${at(story.key)}/archive`).expect(200);
    expect((await update(story, { title: 'X' })).body.error.code).toBe('issue_archived');
    await world.viewer.post(`${at(story.key)}/comments`, { body: 'X' }).expect(409);
    await world.developer
      .post(`${world.base}/issues`, {
        project: 'MED',
        type: 'subtask',
        title: 'X',
        parent: story.key,
      })
      .expect(400);
  });

  it('of a project closes its issues too', async () => {
    const own = await createWorld();
    await create({}, own);
    await own.manager.patch(`${own.base}/projects/MED`, { archived: true }).expect(200);
    await own.developer
      .post(`${own.base}/issues`, { project: 'MED', type: 'task', title: 'X' })
      .expect(409);
    await own.developer.patch(at('MED-1', own), { version: 1, title: 'X' }).expect(409);
    await own.developer.get(at('MED-1', own)).expect(200);
  });
});

describe('issue history', () => {
  it('has every changed field, with old and new values and who did it', async () => {
    const epic = await create({ type: 'epic', title: 'Checkout' });
    const issue = await create({ title: 'Before', labels: ['a'] });
    const changes = {
      title: 'After',
      description: 'Text',
      type: 'bug',
      priority: 'urgent',
      points: 5,
      dueOn: '2027-01-02',
      statusId: statuses['In progress'],
      assigneeId: world.viewer.id,
      parent: epic.key,
      labels: ['b'],
    };
    expect((await update(issue, changes, world.manager)).status).toBe(200);
    const entries = await history(issue.key);
    const byField = Object.fromEntries(
      entries.map((e: { field: string }) => [e.field ?? 'created', e]),
    );
    expect(entries).toHaveLength(11);
    const values = (field: string) => [byField[field].oldValue, byField[field].newValue];
    expect(values('title')).toEqual(['Before', 'After']);
    expect(values('description')).toEqual(['', 'Text']);
    expect(values('type')).toEqual(['task', 'bug']);
    expect(values('priority')).toEqual(['medium', 'urgent']);
    expect(values('points')).toEqual([null, 5]);
    expect(values('dueOn')).toEqual([null, '2027-01-02']);
    expect(values('labels')).toEqual([['a'], ['b']]);
    expect(values('assignee')).toEqual([null, { id: world.viewer.id, name: 'Viewer' }]);
    expect(values('parent')).toEqual([null, { key: epic.key, title: 'Checkout' }]);
    expect(values('status')).toMatchObject([{ name: 'To do' }, { name: 'In progress' }]);
    expect(byField.title).toMatchObject({ by: { name: 'Manager' }, throughClaude: false });
  });

  it('is saved with the change or not at all', async () => {
    const own = await createWorld();
    const s = await statusesOf(own);
    await create({ title: 'Kept' }, own);
    await create({}, own);
    const comment = await own.viewer.post(`${at('MED-1', own)}/comments`, { body: 'Kept' });
    const everything = () =>
      asOwner(
        `select (select json_agg(i order by number) from issues i where project_id = $1) i,
          (select next_issue_number from projects where id = $1) n,
          (select json_agg(l) from labels l where project_id = $1) l,
          (select json_agg(c order by c.id) from comments c where workspace_id = $2) c,
          (select count(*) from activity where project_id = $1) a`,
        [own.projectId, own.workspaceId],
      );
    const before = await everything();
    const failing = vi
      .spyOn(activityService, 'record')
      .mockRejectedValue(new Error('history failed'));
    const path = at('MED-1', own);
    try {
      for (const response of [
        await own.developer.post(`${own.base}/issues`, {
          project: 'MED',
          type: 'task',
          title: 'Lost',
        }),
        await own.developer.patch(path, { version: 1, title: 'Lost', labels: ['lost'] }),
        await own.developer.post(`${path}/move`, { version: 1, statusId: s.Done }),
        await own.developer.post(`${path}/move`, {
          version: 1,
          statusId: s['To do'],
          after: 'MED-2',
        }),
        await own.developer.post(`${path}/archive`),
        await own.viewer.post(`${path}/comments`, { body: 'Lost' }),
        await own.viewer.patch(`${own.base}/comments/${comment.body.id}`, { body: 'Lost' }),
        await own.viewer.delete(`${own.base}/comments/${comment.body.id}`),
      ]) {
        expect(response.status, response.text).toBe(500);
      }
    } finally {
      failing.mockRestore();
    }
    expect(await everything()).toEqual(before);
  });
});

describe('comments', () => {
  it('can be added, edited and deleted by a viewer, who still can’t change the issue', async () => {
    const issue = await create();
    const added = await world.viewer.post(`${at(issue.key)}/comments`, { body: 'First' });
    expect(added.body).toMatchObject({ body: 'First', own: true, editedAt: null });
    const path = `${world.base}/comments/${added.body.id}`;
    const edited = await world.viewer.patch(path, { body: 'Second' });
    expect(edited.body.editedAt).not.toBeNull();
    const seen = await world.manager.get(`${at(issue.key)}/activity?show=comments`);
    expect(seen.body.entries).toMatchObject([{ body: 'Second', own: false }]);
    expect((await update(issue, { title: 'X' }, world.viewer)).status).toBe(403);

    await world.viewer.delete(path).expect(204);
    await world.viewer.patch(path, { body: 'Third' }).expect(404);
    const all = await world.viewer.get(`${at(issue.key)}/activity`);
    expect(all.text).not.toMatch(/First|Second/);
    expect(all.body.entries[0].action).toBe('comment.deleted');
  });

  it('are out of reach once their author leaves the project', async () => {
    const own = await createWorld();
    await create({}, own);
    const added = await own.viewer.post(`${at('MED-1', own)}/comments`, { body: 'Hello' });
    await own.manager.delete(`${own.base}/projects/MED/members/${own.viewer.id}`).expect(204);
    await own.viewer.patch(`${own.base}/comments/${added.body.id}`, { body: 'X' }).expect(404);
    const { body } = await own.manager.get(`${at('MED-1', own)}/activity`);
    expect(body.entries[0]).toMatchObject({ body: 'Hello', by: { name: 'Viewer' } });
  });

  it('refuse nothing but spaces, and say when there are more', async () => {
    const issue = await create();
    await world.viewer.post(`${at(issue.key)}/comments`, { body: ' \n ' }).expect(400);
    for (const body of ['1', '2', '3']) {
      await world.viewer.post(`${at(issue.key)}/comments`, { body }).expect(201);
    }
    const page = async (limit: number) =>
      (await world.viewer.get(`${at(issue.key)}/activity?limit=${limit}`)).body;
    expect((await page(2)).entries.map((e: { body: string }) => e.body)).toEqual(['3', '2']);
    expect((await page(2)).more).toBe(true);
    expect((await page(4)).more).toBe(false);
  });
});

describe('story points', () => {
  const choices = [1, 2, 3, 5, 8, 13];
  const message = 'Choose 1, 2, 3, 5, 8 or 13';

  it('publishes the choices on both tools', async () => {
    const { token } = await claudeOf(world.developer, world);
    const { body } = await send(token, 'tools/list');
    const fields = (name: string) =>
      body.result.tools.find((t: { name: string }) => t.name === name).inputSchema.properties;
    for (const field of [
      fields('create_issues').issues.items.properties.points,
      fields('update_issues').changes.properties.points,
    ]) {
      expect(field.anyOf).toContainEqual(expect.objectContaining({ enum: choices }));
      expect(field.anyOf).toContainEqual({ type: 'null' });
    }
  });

  it('accepts each choice and none on creation and change', async () => {
    const claude = await claudeOf(world.developer, world);
    const issue = await create({ points: 13 });
    const other = await create({ points: 13 });
    for (const points of [...choices, null]) {
      expect((await create({ points })).points).toBe(points);
      expect((await update(issue, { points })).body.points).toBe(points);
      const made = await claude.ok('create_issues', {
        project: 'MED',
        issues: [{ title: 'From Claude', points }],
      });
      expect(made.issues[0].points).toBe(points);
      expect(
        (await claude.ok('update_issues', { keys: [other.key], changes: { points } })).issues[0]
          .points,
      ).toBe(points);
    }
  });

  it('rejects invalid writes before creating or changing anything', async () => {
    const own = await createWorld();
    const claude = await claudeOf(own.developer, own);
    const issue = await create({ points: 3 }, own);
    for (const points of [0, 4, 21, 2.5, '3']) {
      const post = await own.developer
        .post(own.base + '/issues', { project: 'MED', type: 'task', title: 'Invalid', points })
        .expect(400);
      const patch = await own.developer
        .patch(at(issue.key, own), { version: issue.version, points })
        .expect(400);
      for (const response of [post, patch])
        expect(response.body.error).toMatchObject({
          message,
          details: { fields: { points: message } },
        });
      expect(
        (
          await claude.use('create_issues', {
            project: 'MED',
            issues: [{ title: 'First' }, { title: 'Invalid', points }],
          })
        ).error,
      ).toContain(message);
      expect(
        (await claude.use('update_issues', { keys: [issue.key], changes: { points } })).error,
      ).toContain(message);
      expect(await read(issue.key, own)).toMatchObject({ points: 3, version: issue.version });
      expect(
        await asOwner('select number from issues where project_id = $1', [own.projectId]),
      ).toHaveLength(1);
    }
  });

  it('preserves a legacy value until replaced', async () => {
    const issue = await create();
    await asOwner('update issues set points = 4 where project_id = $1 and number = $2', [
      world.projectId,
      issue.key.split('-')[1],
    ]);
    expect((await read(issue.key)).points).toBe(4);
    const claude = await claudeOf(world.developer, world);
    expect((await claude.ok('get_issue', { key: issue.key })).points).toBe(4);
    expect((await update(issue, { title: 'Renamed' })).body).toMatchObject({
      title: 'Renamed',
      points: 4,
    });
    expect((await update(issue, { points: 5 })).body.points).toBe(5);
    expect((await update(issue, { points: 4 })).body.error.details.fields.points).toBe(message);
    expect((await read(issue.key)).points).toBe(5);
  });
});
