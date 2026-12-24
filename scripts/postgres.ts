import { createServer } from 'node:net';
import EmbeddedPostgres from 'embedded-postgres';
import { bootstrap } from '../src/db/bootstrap.js';
import { runMigrations } from '../src/db/migrate.js';

export async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** Runs a private PostgreSQL from node_modules, with Kaj's two users and every migration. */
export async function startPostgres(options: {
  dir: string;
  port: number;
  persistent: boolean;
  fresh: boolean;
}) {
  const postgres = new EmbeddedPostgres({
    databaseDir: options.dir,
    port: options.port,
    persistent: options.persistent,
    user: 'postgres',
    password: 'postgres',
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => undefined,
    onError: () => undefined,
  });
  if (options.fresh) await postgres.initialise();
  await postgres.start();
  if (options.fresh) await postgres.createDatabase('kaj');
  const url = (user: string) => `postgresql://${user}:${user}@127.0.0.1:${options.port}/kaj`;
  const urls = { superuser: url('postgres'), owner: url('kaj_owner'), app: url('kaj_app') };
  await bootstrap(urls.superuser, urls.owner, urls.app);
  await runMigrations(urls.owner, urls.app);
  return { ...urls, stop: () => postgres.stop() };
}
