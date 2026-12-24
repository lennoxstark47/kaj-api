import { generateNKeysBetween } from 'fractional-indexing';
import { beforeAll, describe, expect, it } from 'vitest';
import { claudeOf } from './helpers/claude.js';
import { asOwner, createWorld, type World } from './helpers/world.js';

type Row = { key: string; title: string };

describe('the list of issues in the web app', () => {
  let world: World;
  const list = async (query: string, person = world.developer) =>
    (await person.get(`${world.base}/issues?${query}`).expect(200)).body;
  const keys = async (query: string) =>
    (await list(query)).issues.map((row: Row) => row.key).sort();
  beforeAll(async () => {
    world = await createWorld();
    const { base, developer, manager } = world;
    const { body: sprint } = await manager
      .post(`${base}/projects/MED/sprints`, { name: 'Sprint 1', endsOn: '2099-01-01' })
      .expect(201);
    await manager.post(`${base}/sprints/${sprint.id}/start`).expect(200);
    const add = (fields: object) =>
      developer.post(`${base}/issues`, { project: 'MED', type: 'task', ...fields }).expect(201);
    await add({ type: 'epic', title: 'Checkout' }); // 1
    await add({ title: 'প্যাকিং স্লিপে বাংলা ঠিকানা কেটে যায়', priority: 'high' }); // 2
    await add({ title: 'Reconcile payouts', parent: 'MED-1', assigneeId: developer.id }); // 3
    await add({ type: 'bug', title: 'Map pin', assigneeId: manager.id, sprintId: sprint.id }); // 4
    await add({ type: 'subtask', title: 'Move the pin', parent: 'MED-4' }); // 5
  });

  it.each([
    ['part of an English word', 'query=concil', ['MED-3']],
    ['part of a Bangla word', `query=${encodeURIComponent('কানা')}`, ['MED-2']],
    ['a key', 'query=med-5', ['MED-5']],
    ['the start of a key', 'query=med-', ['MED-2', 'MED-3', 'MED-4']],
    ['several people', 'assignee=me&assignee=none', ['MED-2', 'MED-3']],
    ['several priorities', 'priority=high&priority=low', ['MED-2']],
    ['an epic', 'epic=MED-1', ['MED-3']],
    ['the active sprint', 'sprint=current', ['MED-4']],
    ['a subtask in the sprint of its parent', 'sprint=Sprint%201&type=subtask', ['MED-5']],
    ['the backlog', 'project=MED&sprint=backlog', ['MED-2', 'MED-3']],
    ['a category', 'category=done', []],
  ])('finds %s', async (_what, query, expected) => {
    expect(await keys(query)).toEqual(expected);
  });

  it('counts people without the filter on people, so that others can be added', async () => {
    const { people, total } = await list('assignee=me');
    expect(total).toBe(1);
    const count = (id: string | null) =>
      people.find((row: { id: string | null }) => row.id === id)?.issues;
    expect([count(world.developer.id), count(world.manager.id), count(null)]).toEqual([1, 1, 1]);
  });

  it('refuses a filter that means nothing, and hides projects from outsiders', async () => {
    await world.developer.get(`${world.base}/issues?type=story&type=idea`).expect(400);
    await world.developer.get(`${world.base}/issues?project=NOPE`).expect(404);
    const outside = await list('', world.member);
    expect(outside).toEqual({ issues: [], total: 0, next: null, people: [] });
  });

  it('shows only your own Claude’s changes on Home', async () => {
    const [mine, theirs] = await Promise.all([
      claudeOf(world.developer, world),
      claudeOf(world.manager, world),
    ]);
    await mine.ok('update_issues', { keys: ['MED-3'], changes: { priority: 'low' } });
    await theirs.ok('update_issues', { keys: ['MED-4'], changes: { priority: 'low' } });
    const { body } = await world.developer.get(`${world.base}/claude-changes`).expect(200);
    expect(body).toMatchObject([
      { throughClaude: true, project: 'MED', issue: { key: 'MED-3' }, field: 'priority' },
    ]);
  });
});

describe('with 10,000 issues in a project', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
    const { base, manager, workspaceId, projectId } = world;
    const { body: sprint } = await manager
      .post(`${base}/projects/MED/sprints`, { name: 'Sprint 1', endsOn: '2099-01-01' })
      .expect(201);
    await manager.post(`${base}/sprints/${sprint.id}/start`).expect(200);
    const english = 'refund order pharmacy rider address delivery stock payment photo receipt';
    const bangla = 'ঠিকানা ওষুধ ডেলিভারি ফেরত রাইডার অর্ডার ছবি রসিদ দাম স্টক';
    // Descriptions of about 1,000 characters, one in three in Bangla.
    await asOwner(
      `with made as (
         insert into issues (workspace_id, project_id, number, type, title, description, status_id,
           reporter_id, assignee_id, points, sprint_id, rank, updated_at)
         select $1, $2, n, (array['story', 'task', 'bug'])[n % 3 + 1],
           words[n % 10 + 1] || ' ' || words[n / 10 % 10 + 1] || ' ' || n,
           (select string_agg(words[(n * k + k) % 10 + 1], ' ') from generate_series(1, 140) k),
           (select id from statuses where project_id = $2 order by position offset n % 4 limit 1),
           $3, case when n % 4 = 0 then $3::uuid end, n % 8, case when n <= 200 then $4::uuid end,
           rank, now() - n * interval '1 minute'
         from unnest($5::text[]) with ordinality as t (rank, n),
           lateral (select string_to_array(case when n % 3 = 0 then $7 else $6 end, ' ') words) w
         returning id)
       insert into activity (workspace_id, project_id, issue_id, actor_id, request_id, action)
       select $1, $2, id, $3, gen_random_uuid(), 'issue.created' from made`,
      [
        workspaceId,
        projectId,
        world.developer.id,
        sprint.id,
        generateNKeysBetween(null, null, 10_000),
        english,
        bangla,
      ],
    );
    await asOwner('update projects set next_issue_number = 10001 where id = $1', [projectId]);
    await asOwner('analyze issues, activity');
  });

  it('answers 95% of searches, boards and backlogs within 300 ms', async () => {
    const search = (query: string) => `/issues?project=MED&${query}`;
    const paths = [
      search('category=todo&category=active&sort=priority'),
      search('query=refund'),
      search('query=pharm%20stock'),
      search('query=reciept'), // misspelled
      search(`query=${encodeURIComponent('ঠিকানা')}`),
      search(`query=${encodeURIComponent('ডেলি')}`),
      search('query=nothingmatchesthis'),
      search('query=med-99'),
      search('assignee=me&sort=updated'),
      search('sprint=current&sort=board'),
      search('query=order&limit=100&type=bug'),
      '/projects/MED/board',
      '/projects/MED/backlog',
      '/projects',
    ];
    const times: { path: string; ms: number }[] = [];
    for (let round = 0; round < 10; round += 1) {
      for (const path of paths) {
        const started = performance.now();
        await world.developer.get(`${world.base}${path}`).expect(200);
        times.push({ path, ms: performance.now() - started });
      }
    }
    const slowest = paths
      .map((path) => {
        const own = times.filter((time) => time.path === path).map((time) => time.ms);
        return `${Math.round(own.sort((a, b) => a - b)[4]!)} ms ${decodeURIComponent(path)}`;
      })
      .join('\n');
    const sorted = times.map((time) => time.ms).sort((a, b) => a - b);
    expect(sorted[Math.ceil(sorted.length * 0.95) - 1], slowest).toBeLessThan(300);
  }, 60_000);
});
