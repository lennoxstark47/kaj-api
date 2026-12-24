import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { grantToApp } from './grants.js';

/** Runs migrations as the owner, then gives the app's user only what it needs. */
export async function runMigrations(ownerUrl: string, appUrl: string) {
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    await migrate(drizzle(owner), {
      migrationsFolder: fileURLToPath(new URL('./migrations', import.meta.url)),
    });
    await grantToApp(owner, decodeURIComponent(new URL(appUrl).username));
  } finally {
    await owner.end();
  }
}
