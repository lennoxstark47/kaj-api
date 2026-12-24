import { beforeAll, describe, expect, it } from 'vitest';
import { claudeOf } from './helpers/claude.js';
import { asOwner, createWorld, type World } from './helpers/world.js';
import type { Claude } from './tool-cases.js';

describe('search', () => {
  let one: World;
  let claude: Claude;
  beforeAll(async () => {
    one = await createWorld();
    claude = await claudeOf(one.developer, one);
    await claude.ok('create_issues', {
      project: 'MED',
      issues: [
        { title: 'Checkout', type: 'epic' },
        {
          title: 'Split one order across two pharmacies',
          type: 'story',
          parent: 'Checkout',
          status: 'In progress',
          assignee: 'me',
          points: 8,
        },
        { title: 'Second delivery time', type: 'subtask', parent: 'MED-2' },
        {
          title: 'প্যাকিং স্লিপে বাংলা ঠিকানা কেটে যায়',
          type: 'bug',
          priority: 'high',
          description: 'দীর্ঘ ঠিকানার শেষ লাইন ছাপা হয় না। 100% of long ones.',
          labels: ['ঠিকানা'],
        },
        { title: 'Old idea', status: 'Done', due: '2026-12-01' },
      ],
    });
  });
  const keys = async (input: object) =>
    (await claude.ok('search_issues', input)).issues.map((issue: { key: string }) => issue.key);

  it.each<[string, object, string[]]>([
    ['every word, in any order', { query: 'order split' }, ['MED-2']],
    ['a spelling mistake', { query: 'pharmacys' }, ['MED-2']],
    ['the start of a word', { query: 'pharm' }, ['MED-2']],
    ['Bangla in a title', { query: 'বাংলা ঠিকানা' }, ['MED-4']],
    ['Bangla in a description', { query: 'দীর্ঘ' }, ['MED-4']],
    ['a percent sign as itself', { query: '100%' }, ['MED-4']],
    ['nothing for a lone wildcard', { query: '_' }, []],
    ['a key, whatever the type', { query: 'med-3' }, ['MED-3']],
    ['a Bangla label', { label: 'ঠিকানা' }, ['MED-4']],
    ['an epic by title', { project: 'MED', epic: 'checkout' }, ['MED-2']],
    ['an epic by key', { epic: 'MED-1' }, ['MED-2']],
    ['subtasks when asked', { type: 'subtask' }, ['MED-3']],
    [
      'several types',
      { type: ['bug', 'epic'], sort: 'created', project: 'MED' },
      ['MED-1', 'MED-4'],
    ],
    ['mine', { assignee: 'me' }, ['MED-2']],
    ["nobody's", { assignee: 'none', sort: 'board' }, ['MED-4', 'MED-5']],
    ['a status everywhere', { status: 'done' }, ['MED-5']],
    ['a category', { status_category: ['todo', 'active'], sort: 'priority' }, ['MED-4', 'MED-2']],
    ['a priority', { priority: 'high' }, ['MED-4']],
    ['the earliest due first', { sort: 'due', limit: 1 }, ['MED-5']],
    ['updated today', { updated_since: 'today', sort: 'board' }, ['MED-2', 'MED-4', 'MED-5']],
    ['not updated since next year', { updated_since: '2099-01-01' }, []],
    ['nothing in a sprint when none is active', { sprint: 'current' }, []],
    ['the start of a key', { query: 'med-', sort: 'board' }, ['MED-2', 'MED-4', 'MED-5']],
  ])('finds %s', async (_what, input, expected) => {
    expect(await keys(input)).toEqual(expected);
  });

  it('gives short records, a total and a cursor', async () => {
    const first = await claude.ok('search_issues', { limit: 2, sort: 'board' });
    expect(first).toMatchObject({ total: 3, next_cursor: expect.any(String) });
    expect(first.issues[0]).toEqual({
      key: 'MED-2',
      title: 'Split one order across two pharmacies',
      type: 'story',
      status: 'In progress',
      status_category: 'active',
      priority: 'medium',
      assignee: 'Developer',
      points: 8,
      due: null,
      parent: 'MED-1',
      sprint: null,
      archived: false,
      url: `http://localhost:5173/w/${one.slug}/MED/issues/MED-2`,
    });
    const rest = await claude.ok('search_issues', {
      limit: 2,
      sort: 'board',
      cursor: first.next_cursor,
    });
    expect(rest.issues).toHaveLength(1);
    expect(rest.next_cursor).toBeNull();
    expect((await claude.use('search_issues', { cursor: 'zzz' })).error).toMatch(/next_cursor/);
  });

  it('leaves out archived issues unless asked', async () => {
    const [issue] = (
      await claude.ok('create_issues', { project: 'MED', issues: [{ title: 'Zebra' }] })
    ).issues;
    await claude.ok('archive_issues', { keys: [issue.key], archived: true });
    expect(await keys({ query: 'zebra' })).toEqual([]);
    expect(await keys({ query: 'zebra', include_archived: true })).toEqual([issue.key]);
  });

  it('only looks in projects the person can open, and never names the statuses of others', async () => {
    await one.manager.post(`${one.base}/projects`, { name: 'Secret plan', key: 'SEC' });
    await one.manager
      .post(`${one.base}/issues`, { project: 'SEC', type: 'task', title: 'Hidden order' })
      .expect(201);
    await asOwner(
      `update statuses set name = 'Undercover' where name = 'Done' and project_id =
       (select id from projects where workspace_id = $1 and key = 'SEC')`,
      [one.workspaceId],
    );
    expect(await keys({ query: 'hidden order' })).toEqual([]);
    expect((await claude.use('search_issues', { status: 'nope' })).error).not.toContain('Under');
    for (const name of ['get_workspace', 'list_activity']) {
      expect(JSON.stringify(await claude.ok(name))).not.toMatch(/SEC|Hidden|Secret/);
    }
    const all = await claudeOf(one.admin, one);
    expect((await all.ok('search_issues', { query: 'hidden order' })).total).toBe(1);
  });
});
