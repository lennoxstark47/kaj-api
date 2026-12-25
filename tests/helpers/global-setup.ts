import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { freePort, startPostgres } from '../../scripts/postgres.js';

declare module 'vitest' {
  export interface ProvidedContext {
    db: { superuser: string; owner: string; app: string };
    mailDir: string;
    githubKey: string;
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
  project.provide('db', urls);
  project.provide('mailDir', join(dir, 'mail'));
  // Made for this run. It opens nothing.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  project.provide('githubKey', privateKey.export({ type: 'pkcs1', format: 'pem' }).toString());
  return async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  };
}
