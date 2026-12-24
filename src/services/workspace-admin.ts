import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { hashPassword } from './secrets.js';

/** Commands for the people who run Kaj. They connect as the owner, not as the app. */
async function asOwner<T>(ownerUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    await client.end();
  }
}

export type NewWorkspace = {
  slug: string;
  name: string;
  timeZone?: string;
  admin: { email: string; name: string; password: string };
};

/** Creates a workspace and its first admin. An existing person keeps their own password. */
export async function createWorkspace(ownerUrl: string, input: NewWorkspace) {
  const passwordHash = await hashPassword(input.admin.password);
  return asOwner(ownerUrl, async (client) => {
    const email = input.admin.email.trim().toLowerCase();
    const created = await client.query<{ id: string }>(
      `insert into users (email, name, password_hash) values ($1, $2, $3)
       on conflict (email) do nothing returning id`,
      [email, input.admin.name, passwordHash],
    );
    const user =
      created.rows[0] ??
      (await client.query<{ id: string }>('select id from users where email = $1', [email]))
        .rows[0];
    const workspace = await client.query<{ id: string }>(
      'insert into workspaces (slug, name, time_zone) values ($1, $2, $3) returning id',
      [input.slug, input.name, input.timeZone ?? 'UTC'],
    );
    const ids = [workspace.rows[0]!.id, user!.id];
    await client.query(
      `insert into memberships (workspace_id, user_id, role) values ($1, $2, 'admin')`,
      ids,
    );
    await client.query(
      `insert into activity (workspace_id, actor_id, request_id, action, new_value)
       values ($1, $2, $3, 'workspace.created', $4)`,
      [...ids, randomUUID(), JSON.stringify({ name: input.name })],
    );
    return { workspaceId: ids[0]!, userId: ids[1]!, newPerson: created.rowCount === 1 };
  });
}

/** Blocks access and keeps the data. Returns false if there is no such workspace. */
export async function setWorkspaceSuspended(ownerUrl: string, slug: string, suspended: boolean) {
  return asOwner(ownerUrl, async (client) => {
    const { rowCount } = await client.query(
      `update workspaces set suspended_at = case when $2 then coalesce(suspended_at, now()) end
       where slug = $1`,
      [slug, suspended],
    );
    return rowCount === 1;
  });
}
