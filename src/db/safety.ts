import type pg from 'pg';

/** Refuses a database user that could pass the row-level security policies. */
export async function assertPoliciesApply(pool: pg.Pool) {
  const { rows } = await pool.query<{ bypasses: boolean; owns: boolean; unprotected: string[] }>(`
    select
      exists (select 1 from pg_roles r where (r.rolsuper or r.rolbypassrls)
        and pg_has_role(current_user, r.oid, 'member')) as bypasses,
      exists (select 1 from pg_class c where c.relnamespace = 'public'::regnamespace
        and c.relkind in ('r', 'p') and pg_has_role(current_user, c.relowner, 'member')) as owns,
      array(select c.relname::text from pg_class c where c.relnamespace = 'public'::regnamespace
        and c.relkind in ('r', 'p') and not c.relrowsecurity) as unprotected`);
  const result = rows[0];
  if (!result || result.bypasses || result.owns) {
    throw new Error(
      'Kaj will not start: the user in DATABASE_URL can bypass the separation between workspaces. ' +
        'Use a user that does not own the tables, is not a superuser and has no BYPASSRLS.',
    );
  }
  if (result.unprotected.length > 0) {
    throw new Error(
      `Kaj will not start: no row-level security on ${result.unprotected.join(', ')}.`,
    );
  }
}
