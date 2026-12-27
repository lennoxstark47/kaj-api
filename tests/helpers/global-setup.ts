import { generateKeyPairSync, randomInt } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { freePort, startPostgres } from '../../scripts/postgres.js';

declare module 'vitest' {
  export interface ProvidedContext {
    db: { superuser: string; owner: string; app: string };
    mailDir: string;
    githubKey: string;
    /** Where the ports of this run begin. See setup-file.ts. */
    firstPort: number;
  }
}

/** One new database for the whole run. It never reads .env, so it can't touch a real one. */
export default async function setup(project: TestProject) {
  const dir = await mkdtemp(join(tmpdir(), 'kaj-test-'));
  const { stop, ...urls } = await startPostgres({
    dir: join(dir, 'data'),
    port: await freePort(),
    persistent: false,
    fresh: true,
  });
  // All test files share this database, and the worker in tests/jobs.test.ts takes any job it finds.
  // So jobs of other kinds aren't due for a day. Tests that need them done use runJobs().
  const owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  await owner.query(`
    create function hold_job() returns trigger language plpgsql as $$ begin
      if new.kind not like 'test.%' then new.run_at = now() + interval '1 day'; end if;
      return new;
    end $$;
    create trigger hold_job before insert on jobs for each row execute function hold_job();`);
  await owner.end();
  project.provide('db', urls);
  project.provide('mailDir', join(dir, 'mail'));
  project.provide('firstPort', 20_000 + 3 * randomInt(4_000));
  // Made for this run. It opens nothing.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  project.provide('githubKey', privateKey.export({ type: 'pkcs1', format: 'pem' }).toString());
  return async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  };
}
