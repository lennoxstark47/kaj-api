import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateNKeysBetween } from 'fractional-indexing';
import pg from 'pg';
import { githubSettings, sampleGithub, startGithubForBrowsers } from './e2e-github.js';
import { startOpenRouterForBrowsers } from './e2e-openrouter.js';
import { freePort, startPostgres } from './postgres.js';

// For the web app's browser tests: a new database with sample data and the real server.
const dir = await mkdtemp(join(tmpdir(), 'kaj-e2e-'));
// embedded-postgres can end the process before it removes this folder, so do it on the way out.
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const db = await startPostgres({
  dir,
  port: await freePort(),
  persistent: false,
  fresh: true,
});
Object.assign(process.env, {
  NODE_ENV: 'test',
  KAJ_URL: process.env.KAJ_URL ?? 'http://localhost:47174',
  KAJ_SECRET: 'e2e-only-secret-0123456789-0123456789',
  PORT: process.env.PORT ?? '47100',
  DATABASE_URL: db.app,
  MAIL_OUTBOX_DIR: process.env.MAIL_OUTBOX_DIR ?? join(tmpdir(), 'kaj-e2e-mail'),
  // Never contacted: MAIL_OUTBOX_DIR wins. They are here to be chosen from.
  SMTP_URL: 'smtp://email-smtp.ap-south-1.amazonaws.com:587',
  SMTP_BACKUP_URL: 'smtp://smtp-relay.brevo.com:587',
  MAIL_FROM: 'Kaj <kaj@example.com>',
  LOG_LEVEL: 'warn',
  S3_BUCKET: '',
  ATTACHMENTS_DIR: join(dir, 'files'),
  ...githubSettings(),
});
const openRouter = await startOpenRouterForBrowsers();
const { startServer } = await import('../src/server.js');
const { connect, disconnect } = await import('../src/db/client.js');
const { seed } = await import('./seed-data.js');
const { createWorkspace } = await import('../src/services/workspace-admin.js');
connect(db.app);
await seed(db.owner, 'sample password');
// Empty customers: two for the test that both can create a project called MED, one to connect GitHub,
// one to turn AI on and off, one to draft projects with AI, and one to import a project into.
for (const name of ['North', 'South', 'West', 'Lake', 'Hill', 'Vale']) {
  const slug = name.toLowerCase();
  const admin = {
    email: `${slug}@example.com`,
    name: `${name} Admin`,
    password: 'sample password',
  };
  await createWorkspace(db.owner, { slug, name, admin });
}
await addFullBoard();
const onGithub = await startGithubForBrowsers();
await sampleGithub(onGithub, db.owner);
await disconnect();
const server = await startServer();
console.log(`Test server on port ${process.env.PORT}`);

/** A customer with 500 open issues, for the test of a full board. Written straight to the database: one at a time through the services would take longer than all the other tests. */
async function addFullBoard() {
  const { createProject } = await import('../src/services/projects.js');
  const { workspaceId, userId } = await createWorkspace(db.owner, {
    slug: 'east',
    name: 'East',
    admin: { email: 'east@example.com', name: 'East Admin', password: 'sample password' },
  });
  const project = await createProject(
    {
      workspaceId,
      workspaceSlug: 'east',
      userId,
      workspaceRole: 'admin',
      accessTokenId: null,
      requestId: randomUUID(),
    },
    { name: 'Big board', key: 'BIG' },
  );
  const owner = new pg.Client({ connectionString: db.owner });
  await owner.connect();
  await owner.query(
    `with made as (
       insert into issues (workspace_id, project_id, number, type, title, status_id, reporter_id, rank)
       select $1, $2, n, 'task', 'Issue ' || n, ($3::uuid[])[n % 3 + 1], $4, rank
       from unnest($5::text[]) with ordinality as t (rank, n) returning id)
     insert into activity (workspace_id, project_id, issue_id, actor_id, request_id, action)
     select $1, $2, id, $4, gen_random_uuid(), 'issue.created' from made`,
    [
      workspaceId,
      project.id,
      project.statuses.slice(0, 3).map((status) => status.id),
      userId,
      generateNKeysBetween(null, null, 500),
    ],
  );
  await owner.query('update projects set next_issue_number = 501 where id = $1', [project.id]);
  await owner.end();
}

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void server
      .close()
      .then(() => Promise.all([onGithub.github.stop(), openRouter.stop()]))
      .then(() => db.stop())
      .then(() => process.exit(0));
  });
}
