import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  SMTP_URL: '',
  LOG_LEVEL: 'warn',
});
const { startServer } = await import('../src/server.js');
const { connect, disconnect } = await import('../src/db/client.js');
const { seed } = await import('./seed-data.js');
const { createWorkspace } = await import('../src/services/workspace-admin.js');
connect(db.app);
await seed(db.owner, 'sample password');
// Two empty customers, for the test that both can create a project called MED.
for (const name of ['North', 'South']) {
  const slug = name.toLowerCase();
  const admin = {
    email: `${slug}@example.com`,
    name: `${name} Admin`,
    password: 'sample password',
  };
  await createWorkspace(db.owner, { slug, name, admin });
}
await disconnect();
const server = await startServer();
console.log(`Test server on port ${process.env.PORT}`);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void server
      .close()
      .then(() => db.stop())
      .then(() => process.exit(0));
  });
}
