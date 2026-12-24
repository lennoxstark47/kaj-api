import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

let pool: pg.Pool | undefined;
let db: Database | undefined;

export function connect(connectionString: string) {
  pool = new pg.Pool({ connectionString, max: 10 });
  // An idle connection that drops must not stop the server. The pool replaces it.
  pool.on('error', () => undefined);
  db = drizzle(pool, { schema });
  return pool;
}

export async function disconnect() {
  await pool?.end();
  pool = db = undefined;
}

/**
 * The database with no workspace set, so every tenant table looks empty. For the identity functions
 * only. Everything else goes through withWorkspace.
 */
export function database(): Database {
  if (!db) throw new Error('The database is not connected');
  return db;
}

/** Runs fn in a transaction that can only see and change one workspace. */
export function withWorkspace<T>(
  ctx: { workspaceId: string; userId: string | null },
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return database().transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.workspace_id', ${ctx.workspaceId}, true), set_config('app.user_id', ${ctx.userId ?? ''}, true)`,
    );
    return fn(tx);
  });
}

/** Runs fn as a signed-in person outside any workspace. They can only reach their own user row. */
export function withUser<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return database().transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
    return fn(tx);
  });
}
