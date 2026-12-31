import type pg from 'pg';

/** What the app's database user may do. It never owns a table, and history can't be rewritten. */
const tablePrivileges: Record<string, string> = {
  workspaces: 'select, update (mcp_enabled, mail_service)',
  users: 'select (id, created_at, email, name, theme, placeholder), update (name, theme)',
  memberships: 'select, insert, update',
  invitations: 'select, insert, update, delete',
  sessions: '', // only through functions
  password_resets: '', // only through functions
  projects: 'select, insert, update',
  project_members: 'select, insert, update, delete',
  board_columns: 'select, insert, update, delete',
  workflow_transitions: 'select, insert, update, delete',
  statuses: 'select, insert, update, delete',
  labels: 'select, insert',
  sprints: 'select, insert, update',
  sprint_days: 'select, insert, update',
  issues: 'select, insert, update',
  issue_labels: 'select, insert, delete',
  comments: 'select, insert, update',
  time_entries: 'select, insert, update',
  timesheets: 'select, insert, update',
  access_tokens:
    'select (id, created_at, workspace_id, user_id, name, client_label, scopes, last_used_at, expires_at, revoked_at), insert, update (revoked_at)',
  request_keys: 'select, insert, delete',
  activity: 'select, insert',
  automation_rules:
    'select, insert, update (name, position, trigger, conditions, actions, enabled, enabled_at, acts_for, changed_at, paused_reason, paused_at, failures, version, removed_at)',
  automation_runs: 'select, insert',
  jobs: 'select, insert, update (run_at, taken_until, attempts, finished_at, failed_at)',
  github_installations:
    'select, insert, update (account_name, account_type, read_at, suspended_at, removed_at)',
  github_repositories:
    'select, insert, update (github_installation_id, name, private, read_at, removed_at)',
  project_repositories: 'select, insert, delete',
  pull_requests:
    'select, insert, update (title, branch, base_branch, author, state, review, checks, from_fork, head_commit, commit_count, merged_at, closed_at, github_updated_at, read_at, checks_read_at, tries_read_at)',
  pull_request_commits: 'select, insert, delete',
  pull_request_tries: 'select, insert, update (result, happened_at)',
  issue_pull_requests: 'select, insert, update (added_by_hand, removed_by_hand), delete',
  github_sign_ins: 'select, insert, delete',
  ai_settings:
    'select, insert, update (enabled, key_encrypted, key_set_by, key_set_at, monthly_limit_cents, models, updated_at)',
  ai_requests: 'select, insert, update (model, tokens_in, tokens_out, cost, result, milliseconds)',
  ai_answers: 'select, insert, update (answer, expires_at)',
  attachments:
    'select, insert, update (issue_id, type, parts_received, upload, ready_at, removed_at, removed_by)',
  project_drafts: 'select, insert, update (state, problem, draft, choices), delete',
  project_imports:
    'select, insert, update (parts_received, state, problem, summary, choices, project_id), delete',
  project_import_parts: 'select, insert, delete',
  github_deliveries: '', // only through functions
  github_new_installations: '', // only through functions
};

export async function grantToApp(owner: pg.Client, appUser: string) {
  const app = owner.escapeIdentifier(appUser);
  const { rows } = await owner.query<{ name: string }>(
    `select tablename as name from pg_tables where schemaname = 'public' order by 1`,
  );
  await owner.query('begin');
  try {
    await owner.query(`grant usage on schema public to ${app}`);
    await owner.query(`revoke all on all tables in schema public from ${app}`);
    for (const { name } of rows) {
      const privileges = tablePrivileges[name];
      if (privileges === undefined) throw new Error(`Table "${name}" is not listed in grants.ts`);
      if (privileges) {
        await owner.query(`grant ${privileges} on ${owner.escapeIdentifier(name)} to ${app}`);
      }
    }
    // Functions are open to everyone by default, so close them first.
    await owner.query('revoke execute on all functions in schema public from public');
    await owner.query(`grant execute on all functions in schema public to ${app}`);
    await owner.query('commit');
  } catch (error) {
    await owner.query('rollback');
    throw error;
  }
}
