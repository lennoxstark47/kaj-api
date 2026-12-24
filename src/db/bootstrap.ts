import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { loadEnvFile } from '../config.js';

/**
 * Creates the two database users Kaj needs, using a superuser once:
 * the owner (DATABASE_ADMIN_URL) runs migrations, the app (DATABASE_URL) can't pass the policies.
 * Safe to run again.
 */
export async function bootstrap(superuserUrl: string, ownerUrl: string, appUrl: string) {
  const owner = new URL(ownerUrl);
  const app = new URL(appUrl);
  const client = new pg.Client({ connectionString: superuserUrl });
  await client.connect();
  try {
    for (const url of [owner, app]) {
      const name = decodeURIComponent(url.username);
      const { rowCount } = await client.query('select 1 from pg_roles where rolname = $1', [name]);
      await client.query(
        `${rowCount ? 'alter' : 'create'} role ${client.escapeIdentifier(name)} login nosuperuser nobypassrls
         nocreatedb nocreaterole password ${client.escapeLiteral(decodeURIComponent(url.password))}`,
      );
    }
    const database = client.escapeIdentifier(decodeURIComponent(owner.pathname.slice(1)));
    const ownerName = client.escapeIdentifier(decodeURIComponent(owner.username));
    const appName = client.escapeIdentifier(decodeURIComponent(app.username));
    await client.query(`grant connect, create on database ${database} to ${ownerName}`);
    await client.query(`grant usage, create on schema public to ${ownerName}`);
    await client.query(`grant connect on database ${database} to ${appName}`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadEnvFile();
  const { DATABASE_SUPERUSER_URL, DATABASE_ADMIN_URL, DATABASE_URL } = process.env;
  if (!DATABASE_SUPERUSER_URL || !DATABASE_ADMIN_URL || !DATABASE_URL) {
    throw new Error('Set DATABASE_SUPERUSER_URL, DATABASE_ADMIN_URL and DATABASE_URL first.');
  }
  await bootstrap(DATABASE_SUPERUSER_URL, DATABASE_ADMIN_URL, DATABASE_URL);
  console.log('Database users are ready. Next: npm run db:migrate');
}
