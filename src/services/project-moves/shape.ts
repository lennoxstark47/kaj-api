import { z } from 'zod';
import { ruleAction, ruleCondition, ruleTrigger } from '../../contract/index.js';

/*
 * What is in a project file, table by table and column by column. Export and import both follow this
 * one list. A column that is in the database and not here fails tests/project-moves.test.ts, so nothing
 * new is ever left behind without someone deciding it.
 */

export const formatVersion = 1;

const text = (most = 100_000) => z.string().max(most);
const whole = z.int();
const flag = z.boolean();
const uuid = z.guid();
/** As PostgreSQL writes them, with all six decimals, so that nothing changes its place in a list. */
const moment = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?(Z|[+-]\d\d(:\d\d)?)$/);
const day = z.string().regex(/^\d{4}-\d\d-\d\d$/);

export type Column =
  /** As it is. */
  | { kind: 'keep'; check: z.ZodType }
  /** This row's own id. It gets a new one. */
  | { kind: 'id' }
  /** Shared by rows that belong together. They still do, under a new id. */
  | { kind: 'group' }
  /** The id of another row in the file. */
  | { kind: 'link'; to: TableName; optional: boolean }
  | { kind: 'person'; optional: boolean }
  /** What Claude called itself, when it came through Claude. The token itself never leaves. */
  | { kind: 'claude' }
  /** Whether it happened on GitHub. */
  | { kind: 'github' }
  /** Words in which files and issues can be named. */
  | { kind: 'words'; most: number }
  /** JSON in which ids, files and issues can be named. */
  | { kind: 'json'; check: z.ZodType }
  /** Decided by the import, or not carried. */
  | { kind: 'left'; why: string };

const keep = (check: z.ZodType): Column => ({ kind: 'keep', check });
const maybe = (check: z.ZodType): Column => ({ kind: 'keep', check: check.nullable() });
const link = (to: TableName, optional = false): Column => ({ kind: 'link', to, optional });
const person = (optional = false): Column => ({ kind: 'person', optional });
const words = (most = 100_000): Column => ({ kind: 'words', most });
const json = (check: z.ZodType = z.json()): Column => ({ kind: 'json', check });
const left = (why: string): Column => ({ kind: 'left', why });
const own: Column = { kind: 'id' };
const claude: Column = { kind: 'claude' };

const workspace_id = left('the workspace that imports it');
const start = { id: own, created_at: keep(moment), workspace_id };

export const tableNames = [
  'projects',
  'project_members',
  'board_columns',
  'statuses',
  'workflow_transitions',
  'labels',
  'sprints',
  'sprint_days',
  'issues',
  'issue_labels',
  'attachments',
  'automation_rules',
  'comments',
  'time_entries',
  'timesheets',
  'github_repositories',
  'project_repositories',
  'pull_requests',
  'pull_request_commits',
  'pull_request_tries',
  'issue_pull_requests',
  'activity',
] as const;
export type TableName = (typeof tableNames)[number];

const ofIssue = 'issue_id in (select id from issues where project_id = $1)';
const ofPull = `pull_request_id in (select l.pull_request_id from issue_pull_requests l
  join issues i on i.id = l.issue_id where i.project_id = $1)`;

/** In the order they are saved. $1 is the project. */
export const shape: Record<TableName, { rows: string; columns: Record<string, Column> }> = {
  projects: {
    rows: 'id = $1',
    columns: {
      ...start,
      key: keep(z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/)),
      name: keep(text(200)),
      lead_id: person(),
      next_issue_number: keep(whole.min(1)),
      archived_at: left('an imported project is there to be used'),
      time_shared_from: maybe(moment),
      timesheet_approval: keep(flag),
      ticket_check: keep(flag),
      workflow: keep(z.enum(['open', 'restricted'])),
      settings_version: keep(whole),
    },
  },
  project_members: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      user_id: person(),
      role: keep(z.enum(['viewer', 'developer', 'manager'])),
    },
  },
  board_columns: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      name: keep(text(200)),
      position: keep(whole),
      min_cards: maybe(whole),
      max_cards: maybe(whole),
    },
  },
  statuses: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      name: keep(text(200)),
      category: keep(z.enum(['todo', 'active', 'done'])),
      position: keep(whole),
      column_id: link('board_columns', true),
      canvas_x: maybe(whole),
      canvas_y: maybe(whole),
    },
  },
  workflow_transitions: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      name: maybe(text(200)),
      from_status_id: link('statuses', true),
      to_status_id: link('statuses'),
      who: keep(z.enum(['anyone', 'assignee', 'managers'])),
      required_fields: keep(z.array(text(40)).max(10)),
      subtasks_done: keep(flag),
    },
  },
  labels: {
    rows: 'project_id = $1',
    columns: { ...start, project_id: link('projects'), name: keep(text(200)) },
  },
  sprints: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      name: keep(text(200)),
      goal: maybe(text()),
      starts_on: maybe(day),
      ends_on: maybe(day),
      state: keep(z.enum(['planned', 'active', 'completed'])),
      completed_at: maybe(moment),
    },
  },
  sprint_days: {
    rows: 'sprint_id in (select id from sprints where project_id = $1)',
    columns: {
      ...start,
      sprint_id: link('sprints'),
      day: keep(day),
      points_total: keep(whole),
      points_done: keep(whole),
    },
  },
  issues: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      number: keep(whole.min(1)),
      type: keep(z.enum(['epic', 'story', 'task', 'bug', 'subtask'])),
      title: keep(text(255)),
      description: words(),
      status_id: link('statuses'),
      priority: keep(z.enum(['urgent', 'high', 'medium', 'low'])),
      points: maybe(whole),
      estimate_minutes: maybe(whole),
      due_on: maybe(day),
      assignee_id: person(true),
      reporter_id: person(),
      parent_id: link('issues', true),
      sprint_id: link('sprints', true),
      rank: keep(text(1000)),
      version: keep(whole),
      completed_at: maybe(moment),
      archived_at: maybe(moment),
      updated_at: keep(moment),
      search: left('PostgreSQL makes it from the title and the description'),
    },
  },
  issue_labels: {
    rows: ofIssue,
    columns: { ...start, issue_id: link('issues'), label_id: link('labels') },
  },
  attachments: {
    rows: 'project_id = $1 and issue_id is not null and ready_at is not null and removed_at is null',
    columns: {
      ...start,
      project_id: link('projects'),
      issue_id: link('issues'),
      added_by: person(),
      name: keep(text(1000)),
      type: left('read again from its content'),
      bytes: keep(whole.min(1)),
      parts_received: keep(whole),
      upload: left('only while it is being added'),
      ready_at: keep(moment),
      removed_at: left('removed files are not exported'),
      removed_by: left('removed files are not exported'),
    },
  },
  automation_rules: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      name: keep(text(200)),
      position: keep(whole),
      trigger: json(ruleTrigger),
      conditions: json(z.array(ruleCondition)),
      actions: json(z.array(ruleAction)),
      enabled: left('rules arrive turned off'),
      enabled_at: left('rules arrive turned off'),
      acts_for: person(),
      changed_at: keep(moment),
      paused_reason: left('rules arrive turned off'),
      paused_at: left('rules arrive turned off'),
      failures: left('it begins again'),
      version: keep(whole),
      removed_at: maybe(moment),
    },
  },
  comments: {
    rows: ofIssue,
    columns: {
      ...start,
      issue_id: link('issues'),
      author_id: person(),
      body: words(),
      access_token_id: claude,
      automation_rule_id: link('automation_rules', true),
      edited_at: maybe(moment),
      deleted_at: maybe(moment),
    },
  },
  time_entries: {
    rows: ofIssue,
    columns: {
      ...start,
      issue_id: link('issues'),
      user_id: person(),
      minutes: keep(whole),
      worked_on: keep(day),
      note: keep(text()),
      access_token_id: claude,
      updated_by: person(true),
      removed_at: maybe(moment),
    },
  },
  timesheets: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      user_id: person(),
      week_start: keep(day),
      status: keep(z.enum(['open', 'submitted', 'approved', 'returned'])),
      submitted_at: maybe(moment),
      decided_by: person(true),
      decided_at: maybe(moment),
      reason: maybe(text()),
    },
  },
  // Stored as from an account that was disconnected. Connecting it finds them by GitHub's own number.
  github_repositories: {
    rows: `id in (select repository_id from project_repositories where project_id = $1)
      or id in (select repository_id from pull_requests where id in (
        select l.pull_request_id from issue_pull_requests l
        join issues i on i.id = l.issue_id where i.project_id = $1))`,
    columns: {
      ...start,
      github_installation_id: left('the connection to GitHub stays where it is'),
      github_id: keep(whole.min(1)),
      name: keep(text(300)),
      private: keep(flag),
      read_at: left('it is read again when it is connected'),
      removed_at: left('it counts as disconnected until it is connected here'),
    },
  },
  project_repositories: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      repository_id: link('github_repositories'),
    },
  },
  pull_requests: {
    rows: ofPull.replace('pull_request_id', 'id'),
    columns: {
      ...start,
      repository_id: link('github_repositories'),
      number: keep(whole.min(1)),
      title: keep(text()),
      branch: keep(text(1000)),
      base_branch: keep(text(1000)),
      author: keep(text(300)),
      state: keep(z.enum(['draft', 'open', 'merged', 'closed'])),
      review: keep(z.enum(['none', 'waiting', 'approved', 'changes'])),
      checks: keep(z.enum(['none', 'running', 'passed', 'failed'])),
      from_fork: keep(flag),
      head_commit: keep(text(200)),
      commit_count: keep(whole),
      opened_at: keep(moment),
      merged_at: maybe(moment),
      closed_at: maybe(moment),
      github_updated_at: keep(moment),
      read_at: keep(moment),
      checks_read_at: keep(moment),
      tries_read_at: maybe(moment),
    },
  },
  pull_request_commits: {
    rows: ofPull,
    columns: {
      ...start,
      pull_request_id: link('pull_requests'),
      position: keep(whole),
      sha: keep(text(200)),
      message: keep(text()),
      author: keep(text(300)),
      committed_at: keep(moment),
    },
  },
  pull_request_tries: {
    rows: ofPull,
    columns: {
      ...start,
      pull_request_id: link('pull_requests'),
      commit: keep(text(200)),
      result: keep(z.enum(['passed', 'failed', 'changes'])),
      happened_at: keep(moment),
    },
  },
  issue_pull_requests: {
    rows: ofIssue,
    columns: {
      ...start,
      issue_id: link('issues'),
      pull_request_id: link('pull_requests'),
      added_by_hand: keep(flag),
      removed_by_hand: keep(flag),
    },
  },
  activity: {
    rows: 'project_id = $1',
    columns: {
      ...start,
      project_id: link('projects'),
      issue_id: link('issues', true),
      actor_id: person(),
      access_token_id: claude,
      github_installation_id: { kind: 'github' },
      automation_rule_id: link('automation_rules', true),
      request_id: { kind: 'group' },
      action: keep(text(100)),
      field: maybe(text(100)),
      old_value: json(),
      new_value: json(),
    },
  },
};

/** Tables that aren't in a project file, and why. */
export const notExported: Record<string, string> = {
  workspaces: 'the project goes to another one',
  users: 'only the name and the address, as people of the file. Never a password',
  memberships: 'they belong to the workspace',
  invitations: 'they belong to the workspace',
  sessions: 'a secret',
  password_resets: 'a secret',
  access_tokens: 'a secret',
  request_keys: 'only for a day, and for one token',
  automation_runs: 'a log that is kept for 90 days, not history',
  jobs: 'work that is done where the project is',
  github_installations: 'the connection to GitHub stays where it is',
  github_sign_ins: 'a secret',
  github_deliveries: 'messages, not data',
  github_new_installations: 'they belong to the server',
  ai_settings: 'a secret, and it belongs to the workspace',
  ai_requests: 'what the workspace paid for',
  ai_answers: 'kept for 30 days, to pay once',
  project_drafts: 'projects that do not exist yet',
  project_imports: 'files on their way in',
  project_import_parts: 'files on their way in',
};

export type Row = Record<string, unknown>;

const checkOf = (column: Column): z.ZodType | null => {
  switch (column.kind) {
    case 'keep':
      return column.check;
    case 'id':
    case 'group':
      return uuid;
    case 'link':
    case 'person':
      return column.optional ? uuid.nullable() : uuid;
    case 'claude':
      return text(200).nullable();
    case 'github':
      return flag;
    case 'words':
      return text(column.most);
    // What a rule may hold is checked once its ids are the new ones.
    case 'json':
      return z.json();
    case 'left':
      return null;
  }
};

const rowOf = (columns: Record<string, Column>) =>
  z.strictObject(
    Object.fromEntries(
      Object.entries(columns).flatMap(([name, column]) => {
        const check = checkOf(column);
        return check ? [[name, check]] : [];
      }),
    ),
  );

const people = z.array(
  z.strictObject({ id: uuid, name: z.string().min(1).max(200), email: z.string().min(1).max(254) }),
);

export const projectFile = z.strictObject({
  kaj: z.literal('project'),
  version: z.literal(formatVersion),
  exported_at: moment,
  files_included: flag,
  people,
  tables: z.strictObject(
    Object.fromEntries(
      tableNames.map((name) => [name, z.array(rowOf(shape[name].columns))]),
    ) as unknown as Record<TableName, z.ZodArray<z.ZodType<Row>>>,
  ),
});
export type ProjectFile = z.infer<typeof projectFile>;
