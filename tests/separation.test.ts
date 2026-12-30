import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { database, withWorkspace } from '../src/db/client.js';
import { assertPoliciesApply } from '../src/db/safety.js';
import { createWorld, asOwner, newAccessToken, type World } from './helpers/world.js';
import { newPlaceholder } from './route-cases.js';

let a: World;
let b: World;
beforeAll(async () => {
  [a, b] = await Promise.all([createWorld(), createWorld()]);
  await a.admin.post(`${a.base}/invitations`, {
    email: `${randomUUID()}@example.com`,
    role: 'member',
  });
  for (const world of [a, b]) {
    const issue = { project: 'MED', type: 'task', title: 'A task', labels: ['orders'] };
    await world.manager.post(`${world.base}/issues`, issue).expect(201);
    await world.manager.post(`${world.base}/issues/MED-1/comments`, { body: 'Hello' }).expect(201);
    const planned = { name: 'Sprint 1', endsOn: '2099-01-01' };
    const sprint = await world.manager.post(`${world.base}/projects/MED/sprints`, planned);
    await world.manager.post(`${world.base}/sprints/${sprint.body.id}/start`).expect(200);
    await world.manager.post(`${world.base}/issues/MED-1/time`, { minutes: 30 }).expect(201);
    await asOwner(
      `insert into timesheets (workspace_id, project_id, user_id, week_start, status)
       values ($1, $2, $3, '2026-12-14', 'submitted')`,
      [world.workspaceId, world.projectId, world.manager.id],
    );
    await asOwner(
      `insert into workflow_transitions (workspace_id, project_id, from_status_id, to_status_id)
       select $1, $2, null, id from statuses where project_id = $2 order by position limit 1`,
      [world.workspaceId, world.projectId],
    );
    await asOwner(
      `with rule as (
         insert into automation_rules
           (workspace_id, project_id, name, position, trigger, conditions, actions, enabled, acts_for)
         values ($1, $2, 'A rule', 0, '{"kind":"comment"}', '[]', '[]', false, $3) returning id)
       insert into automation_runs
         (workspace_id, rule_id, issue_id, event_id, chain_id, step, result, details)
       select $1, rule.id, i.id, gen_random_uuid(), gen_random_uuid(), 1, 'nothing',
         '{"start":{"kind":"comment"},"why":"already"}' from rule, issues i
       where i.project_id = $2 limit 1`,
      [world.workspaceId, world.projectId, world.manager.id],
    );
    await asOwner(
      `insert into project_drafts (workspace_id, created_by, name, key, state, problem, expires_at)
       values ($1, $2, 'Clinic booking', 'CLN', 'failed', 'Try again', now() + interval '7 days')`,
      [world.workspaceId, world.manager.id],
    );
    await asOwner(
      `insert into attachments (workspace_id, project_id, issue_id, added_by, name, type, bytes, parts_received, ready_at)
       select $1, $2, id, $3, 'notes.txt', 'text/plain', 5, 1, now() from issues where project_id = $2 limit 1`,
      [world.workspaceId, world.projectId, world.manager.id],
    );
    // Finished, so that the worker in tests/jobs.test.ts leaves it alone.
    await asOwner(
      `insert into jobs (workspace_id, kind, payload, finished_at) values ($1, 'test.none', '{}', now())`,
      [world.workspaceId],
    );
    await asOwner(
      `with account as (
         insert into github_installations (workspace_id, installation_id, account_name, account_type, connected_by)
         values ($1, $2, 'shebok-health', 'Organization', $3) returning id),
       repository as (
         insert into github_repositories (workspace_id, github_installation_id, github_id, name, private)
         select $1, id, 77, 'shebok-health/web-shop', true from account returning id),
       going as (
         insert into github_sign_ins (workspace_id, user_id, state_hash, session_hash, expires_at)
         values ($1, $3, $4, 'x', now())),
       pull as (
         insert into pull_requests (workspace_id, repository_id, number, title, branch, base_branch, author,
           state, review, checks, from_fork, head_commit, commit_count, opened_at, github_updated_at, read_at, checks_read_at)
         select $1, id, 1, 'MED-1', 'x', 'main', 'priya-sen', 'open', 'none', 'none', false, 'abc', 1, now(), now(), now(), now()
         from repository returning id),
       written as (
         insert into pull_request_commits (workspace_id, pull_request_id, position, sha, message, author, committed_at)
         select $1, id, 0, 'abc', 'First', 'priya-sen', now() from pull),
       tried as (
         insert into pull_request_tries (workspace_id, pull_request_id, commit, result, happened_at)
         select $1, id, 'abc', 'passed', now() from pull),
       linked as (
         insert into issue_pull_requests (workspace_id, issue_id, pull_request_id)
         select $1, i.id, pull.id from pull, issues i where i.workspace_id = $1 limit 1)
       insert into project_repositories (workspace_id, project_id, repository_id)
       select $1, $5, id from repository`,
      [
        world.workspaceId,
        world === a ? 9_000_000_001 : 9_000_000_002,
        world.admin.id,
        world.slug,
        world.projectId,
      ],
    );
    // Not expired, or the clean-up that another test runs at the same time would take them.
    await asOwner(
      `with settings as (insert into ai_settings (workspace_id) values ($1)),
       request as (
         insert into ai_requests (workspace_id, user_id, job, model, cost, result)
         values ($1, $2, 'write', 'a/model', 0.0001, 'done'))
       insert into ai_answers (workspace_id, fingerprint, job, answer, expires_at)
       values ($1, 'abc', 'write', '{}', now() + interval '1 hour')`,
      [world.workspaceId, world.admin.id],
    );
    const token = await newAccessToken(world.manager, world);
    await asOwner(
      `insert into request_keys (workspace_id, access_token_id, key, response, expires_at)
       values ($1, $2, 'one', '{}', now() + interval '1 hour')`,
      [world.workspaceId, token.id],
    );
    await asOwner(
      `with one as (
         insert into project_imports (workspace_id, created_by, bytes, expires_at)
         values ($1, $2, 1, now() + interval '1 hour') returning id)
       insert into project_import_parts (workspace_id, import_id, part, bytes)
       select $1, id, 1, 'x' from one`,
      [world.workspaceId, world.admin.id],
    );
  }
});

const count = async (
  db: { execute: ReturnType<typeof database>['execute'] },
  query: ReturnType<typeof sql>,
) => Number((await db.execute<{ n: string }>(query)).rows[0]!.n);

const tenantTables = [
  'memberships',
  'invitations',
  'projects',
  'project_drafts',
  'project_import_parts',
  'project_imports',
  'project_members',
  'board_columns',
  'statuses',
  'labels',
  'issues',
  'issue_labels',
  'comments',
  'attachments',
  'activity',
  'access_tokens',
  'request_keys',
  'sprints',
  'sprint_days',
  'time_entries',
  'timesheets',
  'workflow_transitions',
  'jobs',
  'github_installations',
  'github_repositories',
  'project_repositories',
  'pull_requests',
  'pull_request_commits',
  'pull_request_tries',
  'issue_pull_requests',
  'github_sign_ins',
  'automation_rules',
  'automation_runs',
  'ai_settings',
  'ai_requests',
  'ai_answers',
];

/** The database's own message. Drizzle wraps it. */
const failure = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  return String((error as { cause?: Error })?.cause?.message ?? error);
};

describe('row-level security', () => {
  it('lists every table that has a workspace', async () => {
    const rows = await asOwner<{ t: string }>(
      `select table_name as t from information_schema.columns
       where table_schema = 'public' and column_name = 'workspace_id' order by 1`,
    );
    expect(rows.map((row) => row.t)).toEqual([...tenantTables].sort());
  });

  it.each([...tenantTables, 'workspaces', 'users'])(
    '%s looks empty when no workspace is set',
    async (table) => {
      const [all] = await asOwner<{ n: string }>(`select count(*) n from ${table}`);
      expect(Number(all!.n)).toBeGreaterThan(0);
      const query = sql`select count(id) n from ${sql.identifier(table)}`;
      expect(await count(database(), query)).toBe(0);
    },
  );

  it.each(tenantTables)('%s only shows the current workspace', async (table) => {
    await withWorkspace({ workspaceId: a.workspaceId, userId: a.admin.id }, async (tx) => {
      const from = sql`from ${sql.identifier(table)}`;
      expect(await count(tx, sql`select count(*) n ${from}`)).toBeGreaterThan(0);
      expect(
        await count(tx, sql`select count(*) n ${from} where workspace_id = ${b.workspaceId}`),
      ).toBe(0);
    });
  });

  it("can't make or replace a placeholder outside the current workspace", async () => {
    expect(
      await failure(database().execute(sql`select placeholder_create('A', 'a@example.com')`)),
    ).toMatch(/No workspace/);
    const theirs = await newPlaceholder(b);
    const own = await newPlaceholder(a);
    const replace = (placeholder: string, person: string) =>
      failure(
        withWorkspace({ workspaceId: a.workspaceId, userId: a.admin.id }, (tx) =>
          tx.execute(sql`select placeholder_replace(${placeholder}, ${person})`),
        ),
      );
    for (const [placeholder, person] of [
      [theirs, a.member.id],
      [own, b.member.id],
      [a.viewer.id, a.member.id],
      [own, own],
    ] as const) {
      expect(await replace(placeholder, person)).toMatch(/Not a placeholder and a person/);
    }
  });

  it('forgets the workspace when the transaction ends', async () => {
    await withWorkspace({ workspaceId: a.workspaceId, userId: a.admin.id }, (tx) =>
      tx.execute(sql`select 1`),
    );
    for (let i = 0; i < 12; i += 1) {
      expect(await count(database(), sql`select count(*) n from projects`)).toBe(0);
    }
  });

  it('refuses to write into another workspace', async () => {
    const write = withWorkspace({ workspaceId: a.workspaceId, userId: a.admin.id }, (tx) =>
      tx.execute(
        sql`insert into projects (workspace_id, key, name, lead_id) values (${b.workspaceId}, 'BAD', 'Bad', ${b.manager.id})`,
      ),
    );
    expect(await failure(write)).toMatch(/row-level security/);
  });

  it("can't change or delete another workspace's rows", async () => {
    await withWorkspace({ workspaceId: a.workspaceId, userId: a.admin.id }, async (tx) => {
      const change = await tx.execute(
        sql`update projects set name = 'Taken' where id = ${b.projectId}`,
      );
      const remove = await tx.execute(sql`delete from statuses where project_id = ${b.projectId}`);
      expect([change.rowCount, remove.rowCount]).toEqual([0, 0]);
    });
  });

  it('refuses links between workspaces, even for the owner', async () => {
    const link = (columns: string, values: unknown[]) =>
      failure(
        asOwner(
          `insert into project_members (workspace_id, project_id, user_id, role) values (${columns}, 'viewer')`,
          values,
        ),
      );
    // A project from b, then a person from b, inside a.
    expect(await link('$1, $2, $3', [a.workspaceId, b.projectId, a.member.id])).toMatch(
      /project_members_project/,
    );
    expect(await link('$1, $2, $3', [a.workspaceId, a.projectId, b.member.id])).toMatch(
      /project_members_person/,
    );
    expect(
      await failure(
        asOwner('update projects set lead_id = $1 where id = $2', [b.manager.id, a.projectId]),
      ),
    ).toMatch(/projects_lead/);
  });

  it.each([
    ['status_id', 'select id from statuses where workspace_id = $1 limit 1', 'issues_status_link'],
    [
      'assignee_id',
      'select user_id id from memberships where workspace_id = $1 limit 1',
      'issues_assignee_link',
    ],
    ['parent_id', 'select id from issues where workspace_id = $1 limit 1', 'issues_parent_link'],
    ['project_id', 'select id from projects where workspace_id = $1 limit 1', 'issues_project'],
    ['sprint_id', 'select id from sprints where workspace_id = $1 limit 1', 'issues_sprint_link'],
  ])("refuses an issue whose %s is another workspace's", async (column, find, rule) => {
    const [theirs] = await asOwner<{ id: string }>(find, [b.workspaceId]);
    const link = asOwner(`update issues set ${column} = $1 where workspace_id = $2`, [
      theirs!.id,
      a.workspaceId,
    ]);
    expect(await failure(link)).toContain(rule);
  });

  it("refuses a project that uses another workspace's repository", async () => {
    const link = asOwner(
      `insert into project_repositories (workspace_id, project_id, repository_id)
       select $1, $2, id from github_repositories where workspace_id = $3`,
      [a.workspaceId, a.projectId, b.workspaceId],
    );
    expect(await failure(link)).toMatch(/project_repositories_link/);
  });

  it.each([
    ['read sessions', sql`select * from sessions`],
    ['read reset links', sql`select * from password_resets`],
    ['read GitHub message numbers', sql`select * from github_deliveries`],
    ['read who installed the app', sql`select * from github_new_installations`],
    ['read token hashes', sql`select token_hash from access_tokens`],
    ['read password hashes', sql`select password_hash from users`],
    ['rewrite history', sql`update activity set action = 'x'`],
    ['erase history', sql`delete from activity`],
    ['erase an issue', sql`delete from issues`],
    ['erase a comment', sql`delete from comments`],
    ['erase a sprint', sql`delete from sprints`],
    ['erase daily figures', sql`delete from sprint_days`],
    ['erase time', sql`delete from time_entries`],
    ['erase a timesheet', sql`delete from timesheets`],
    ['erase a job', sql`delete from jobs`],
    ['change what a job is about', sql`update jobs set payload = '{}'`],
    ['turn the policies off', sql`alter table projects disable row level security`],
  ])("the app's user can't %s", async (_what, query) => {
    expect(await failure(database().execute(query))).toMatch(/permission denied|must be owner/);
  });

  it("can't change another person, even in the same workspace", async () => {
    await withWorkspace({ workspaceId: a.workspaceId, userId: a.admin.id }, async (tx) => {
      const result = await tx.execute(sql`update users set name = 'X' where id = ${a.member.id}`);
      expect(result.rowCount).toBe(0);
    });
  });
});

describe('the startup check', () => {
  const check = async (url: string) => {
    const pool = new pg.Pool({ connectionString: url });
    try {
      await assertPoliciesApply(pool);
    } finally {
      await pool.end();
    }
  };
  it("accepts the app's user", async () => {
    await expect(check(inject('db').app)).resolves.toBeUndefined();
  });
  it.each(['owner', 'superuser'] as const)('refuses the %s', async (who) => {
    await expect(check(inject('db')[who])).rejects.toThrow(/will not start/);
  });
});
