import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { startPostgres } from './postgres.js';

// Everything a new developer needs, in one command: settings, a private PostgreSQL with sample
// data, and the API. The database stays in .pgdata between runs. Delete that folder to start again.
const dir = '.pgdata';
const samplePassword = 'sample password';

if (!existsSync('.env')) {
  const secret = randomBytes(32).toString('hex');
  const settings = readFileSync('.env.example', 'utf8').replace(
    /^KAJ_SECRET=$/m,
    `KAJ_SECRET=${secret}`,
  );
  writeFileSync('.env', settings, { mode: 0o600 });
  console.log('Wrote .env from .env.example, with a new secret.');
}

const fresh = !existsSync(`${dir}/PG_VERSION`);
const db = await startPostgres({ dir, port: 5439, persistent: true, fresh });
// These win over .env, so this command never touches another database.
const env: NodeJS.ProcessEnv = {
  ...process.env,
  DATABASE_URL: db.app,
  DATABASE_ADMIN_URL: db.owner,
  // Files on issues work at once, also with a .env from before they existed.
  ...(process.env.S3_BUCKET || process.env.ATTACHMENTS_DIR
    ? {}
    : { ATTACHMENTS_DIR: '.attachments' }),
};

const run = (...args: string[]) =>
  spawn(process.execPath, ['--import', 'tsx', ...args], { env, stdio: 'inherit' });
if (fresh) {
  env.KAJ_SEED_PASSWORD = samplePassword;
  const seeding = run('scripts/seed.ts');
  await new Promise((resolve) => seeding.once('exit', resolve));
}

console.log(`Sign in with priya@example.com and "${samplePassword}".`);
const api = spawn('npx', ['tsx', 'watch', '--clear-screen=false', 'src/server.ts'], {
  env,
  stdio: 'inherit',
});
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => api.kill('SIGTERM'));
api.once('exit', (code) => void db.stop().then(() => process.exit(code ?? 0)));
