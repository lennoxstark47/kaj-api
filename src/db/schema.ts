import { sql, type SQL } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import type {
  draftChoices,
  draftedProject,
  RuleAction,
  RuleCondition,
  RuleTrigger,
} from '../contract/index.js';
import type { OwnChoice } from '../services/ai/models.js';
import type { RunDetails } from '../services/automation/details.js';
import type { ImportChoices, ImportSummary } from '../services/project-moves/kinds.js';

/**
 * Every tenant table has workspace_id, a policy, and links that include workspace_id.
 * After adding a table, list it in grants.ts or migrating fails.
 */

const id = () => uuid('id').primaryKey().defaultRandom();
const at = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => at('created_at').notNull().defaultNow();
const workspaceId = () => uuid('workspace_id').notNull();
/** Compared byte by byte, whatever language the database is set to. Ranks depend on this. */
const byteText = customType<{ data: string }>({ dataType: () => 'text COLLATE "C"' });
const byteArray = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

// The settings end with the transaction and are then an empty string, so '' must mean "not set".
const currentWorkspace = sql`nullif(current_setting('app.workspace_id', true), '')::uuid`;
const currentUser = sql`nullif(current_setting('app.user_id', true), '')::uuid`;

const inWorkspace = (condition: SQL = sql`workspace_id = ${currentWorkspace}`) =>
  pgPolicy('workspace_only', {
    as: 'permissive',
    for: 'all',
    using: condition,
    withCheck: condition,
  });

export const workspaces = pgTable(
  'workspaces',
  {
    id: id(),
    createdAt: createdAt(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    timeZone: text('time_zone').notNull().default('UTC'),
    mcpEnabled: boolean('mcp_enabled').notNull().default(true),
    /** The mail service an admin put first. Empty for the server's own order. See services/mail.ts. */
    mailService: text('mail_service'),
    suspendedAt: at('suspended_at'),
  },
  () => [
    inWorkspace(sql`id = ${currentWorkspace}`),
    check('workspaces_slug_format', sql`slug ~ '^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$'`),
  ],
);

export const users = pgTable(
  'users',
  {
    id: id(),
    createdAt: createdAt(),
    email: text('email').notNull().unique(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    theme: text('theme', { enum: ['system', 'light', 'dark'] })
      .notNull()
      .default('system'),
    /** Stands for someone in an imported project who isn't here. It can never sign in. */
    placeholder: boolean('placeholder').notNull().default(false),
  },
  () => [
    // Yourself, and people in the current workspace. You can only change yourself.
    pgPolicy('people_in_workspace', {
      for: 'select',
      using: sql`id = ${currentUser} or exists (select 1 from memberships m where m.user_id = users.id and m.workspace_id = ${currentWorkspace})`,
    }),
    pgPolicy('change_yourself', {
      for: 'update',
      using: sql`id = ${currentUser}`,
      withCheck: sql`id = ${currentUser}`,
    }),
    check('users_email_lowercase', sql`email = lower(email)`),
    check('users_theme', sql`theme in ('system', 'light', 'dark')`),
    check('users_placeholder', sql`not placeholder or email like '%.invalid'`),
  ],
);

export const memberships = pgTable(
  'memberships',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    role: text('role', { enum: ['admin', 'member'] }).notNull(),
    deactivatedAt: at('deactivated_at'),
    /** Only for a placeholder: the address of the person it stands for, to find them later. */
    placeholderEmail: text('placeholder_email'),
  },
  (t) => [
    unique('memberships_workspace_user').on(t.workspaceId, t.userId),
    index('memberships_user').on(t.userId),
    inWorkspace(),
    check('memberships_role', sql`role in ('admin', 'member')`),
    check(
      'memberships_placeholder',
      sql`placeholder_email is null or (deactivated_at is not null and role = 'member')`,
    ),
  ],
);

export const invitations = pgTable(
  'invitations',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    email: text('email').notNull(),
    role: text('role', { enum: ['admin', 'member'] }).notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    invitedBy: uuid('invited_by').notNull(),
    expiresAt: at('expires_at').notNull(),
    acceptedAt: at('accepted_at'),
    /** Empty when this server can't send email. */
    emailState: text('email_state', { enum: ['waiting', 'sent', 'failed'] }),
    /** Name of the mail service that took it. */
    emailedBy: text('emailed_by'),
    /** The token, encrypted, only until the email is sent. See services/mail-jobs.ts. */
    linkLocked: text('link_locked'),
  },
  (t) => [
    foreignKey({
      name: 'invitations_invited_by',
      columns: [t.workspaceId, t.invitedBy],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    // One waiting invitation per address. Inviting again replaces it.
    uniqueIndex('invitations_one_waiting')
      .on(t.workspaceId, t.email)
      .where(sql`accepted_at is null`),
    inWorkspace(),
    check('invitations_role', sql`role in ('admin', 'member')`),
    check('invitations_email_lowercase', sql`email = lower(email)`),
    check('invitations_email_state', sql`email_state in ('waiting', 'sent', 'failed')`),
    check('invitations_link_locked', sql`link_locked is null or email_state = 'waiting'`),
  ],
);

// No workspace: a person signs in once for all their workspaces. The app can't read this table or
// password_resets directly, only through the functions in the identity migration.
export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    createdAt: createdAt(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [index('sessions_user').on(t.userId)],
).enableRLS();

export const passwordResets = pgTable(
  'password_resets',
  {
    id: id(),
    createdAt: createdAt(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: at('expires_at').notNull(),
    usedAt: at('used_at'),
    /** The token, encrypted, only until the email is sent. See services/mail-jobs.ts. */
    linkLocked: text('link_locked'),
  },
  (t) => [index('password_resets_user').on(t.userId)],
).enableRLS();

export const projects = pgTable(
  'projects',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    key: text('key').notNull(),
    name: text('name').notNull(),
    leadId: uuid('lead_id').notNull(),
    nextIssueNumber: integer('next_issue_number').notNull().default(1),
    archivedAt: at('archived_at'),
    timeSharedFrom: at('time_shared_from'),
    timesheetApproval: boolean('timesheet_approval').notNull().default(false),
    /** Whether Kaj says what could be clearer in a new issue. */
    ticketCheck: boolean('ticket_check').notNull().default(true),
    /** open: any status to any other. restricted: only the moves in workflow_transitions. */
    workflow: text('workflow', { enum: ['open', 'restricted'] })
      .notNull()
      .default('open'),
    /** Raised whenever the board or the workflow is saved, so two people can't save over each other. */
    settingsVersion: integer('settings_version').notNull().default(1),
  },
  (t) => [
    unique('projects_workspace_key').on(t.workspaceId, t.key),
    unique('projects_workspace_id').on(t.workspaceId, t.id),
    foreignKey({
      name: 'projects_lead',
      columns: [t.workspaceId, t.leadId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
    check('projects_key_format', sql`key ~ '^[A-Z][A-Z0-9]{1,9}$'`),
    check('projects_workflow', sql`workflow in ('open', 'restricted')`),
  ],
);

export const projectMembers = pgTable(
  'project_members',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    userId: uuid('user_id').notNull(),
    role: text('role', { enum: ['viewer', 'developer', 'manager'] }).notNull(),
  },
  (t) => [
    unique('project_members_project_user').on(t.projectId, t.userId),
    index('project_members_user').on(t.workspaceId, t.userId),
    foreignKey({
      name: 'project_members_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    foreignKey({
      name: 'project_members_person',
      columns: [t.workspaceId, t.userId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
    check('project_members_role', sql`role in ('viewer', 'developer', 'manager')`),
  ],
);

/** A place on the board. It holds one or more statuses, or none while it is being filled. */
export const boardColumns = pgTable(
  'board_columns',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    minCards: integer('min_cards'),
    maxCards: integer('max_cards'),
  },
  (t) => [
    unique('board_columns_workspace_id').on(t.workspaceId, t.id),
    // A status's column must be in the same project, so the link includes project_id.
    unique('board_columns_project_id').on(t.projectId, t.id),
    index('board_columns_project').on(t.projectId, t.position),
    foreignKey({
      name: 'board_columns_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    inWorkspace(),
    check(
      'board_columns_limits',
      sql`(min_cards is null or min_cards > 0) and (max_cards is null or max_cards > 0)
        and (min_cards is null or max_cards is null or min_cards <= max_cards)`,
    ),
  ],
);

export const statuses = pgTable(
  'statuses',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    name: text('name').notNull(),
    category: text('category', { enum: ['todo', 'active', 'done'] }).notNull(),
    position: integer('position').notNull(),
    /** Empty when the status isn't on the board. Its issues then show only in lists and search. */
    columnId: uuid('column_id'),
    /** Its place on the workflow canvas, for everyone. Both empty until someone saves the drawing. */
    canvasX: integer('canvas_x'),
    canvasY: integer('canvas_y'),
  },
  (t) => [
    unique('statuses_workspace_id').on(t.workspaceId, t.id),
    unique('statuses_project_id').on(t.projectId, t.id),
    // Claude finds a status by its name, so two can't differ only in their capitals.
    uniqueIndex('statuses_project_name').on(t.projectId, sql`lower(${t.name})`),
    index('statuses_project').on(t.projectId, t.position),
    foreignKey({
      name: 'statuses_project_link',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    foreignKey({
      name: 'statuses_column',
      columns: [t.projectId, t.columnId],
      foreignColumns: [boardColumns.projectId, boardColumns.id],
    }),
    inWorkspace(),
    check('statuses_category', sql`category in ('todo', 'active', 'done')`),
    check('statuses_canvas', sql`(canvas_x is null) = (canvas_y is null)`),
  ],
);

/**
 * The moves a restricted workflow allows. An empty from_status_id means any status, which is used
 * only when no exact move fits.
 */
export const workflowTransitions = pgTable(
  'workflow_transitions',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    /** What people call it, such as "Start work". Empty when it has no name. */
    name: text('name'),
    /** Empty for "any status". */
    fromStatusId: uuid('from_status_id'),
    toStatusId: uuid('to_status_id').notNull(),
    who: text('who', { enum: ['anyone', 'assignee', 'managers'] })
      .notNull()
      .default('anyone'),
    /** Any of assignee, points, estimate, due, description. */
    requiredFields: text('required_fields')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    subtasksDone: boolean('subtasks_done').notNull().default(false),
  },
  (t) => [
    unique('workflow_transitions_workspace_id').on(t.workspaceId, t.id),
    // One row for each pair, and one for each "any" and to. Two partial indexes, because an empty
    // value never equals another, so a plain unique would allow the same "any" move twice.
    uniqueIndex('workflow_transitions_pair')
      .on(t.projectId, t.fromStatusId, t.toStatusId)
      .where(sql`from_status_id is not null`),
    uniqueIndex('workflow_transitions_any')
      .on(t.projectId, t.toStatusId)
      .where(sql`from_status_id is null`),
    index('workflow_transitions_project').on(t.projectId),
    foreignKey({
      name: 'workflow_transitions_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    // Both ends are statuses of the same project.
    foreignKey({
      name: 'workflow_transitions_from',
      columns: [t.projectId, t.fromStatusId],
      foreignColumns: [statuses.projectId, statuses.id],
    }),
    foreignKey({
      name: 'workflow_transitions_to',
      columns: [t.projectId, t.toStatusId],
      foreignColumns: [statuses.projectId, statuses.id],
    }),
    inWorkspace(),
    check('workflow_transitions_who', sql`who in ('anyone', 'assignee', 'managers')`),
    check(
      'workflow_transitions_not_itself',
      sql`from_status_id is null or from_status_id <> to_status_id`,
    ),
    check(
      'workflow_transitions_fields',
      sql`required_fields <@ array['assignee', 'points', 'estimate', 'due', 'description']::text[]`,
    ),
  ],
);

export const labels = pgTable(
  'labels',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    name: text('name').notNull(),
  },
  (t) => [
    unique('labels_workspace_id').on(t.workspaceId, t.id),
    uniqueIndex('labels_project_name').on(t.projectId, sql`lower(${t.name})`),
    foreignKey({
      name: 'labels_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    inWorkspace(),
  ],
);

/** What Claude connects with. It acts as one person in one workspace. Only a hash is kept. */
export const accessTokens = pgTable(
  'access_tokens',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    userId: uuid('user_id').notNull(),
    name: text('name').notNull(),
    clientLabel: text('client_label').notNull().default('Claude'),
    tokenHash: text('token_hash').notNull().unique(),
    scopes: text('scopes').array().notNull(),
    lastUsedAt: at('last_used_at'),
    expiresAt: at('expires_at').notNull(),
    revokedAt: at('revoked_at'),
  },
  (t) => [
    unique('access_tokens_workspace_id').on(t.workspaceId, t.id),
    index('access_tokens_user').on(t.workspaceId, t.userId),
    foreignKey({
      name: 'access_tokens_person',
      columns: [t.workspaceId, t.userId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
    check(
      'access_tokens_scopes',
      sql`scopes <@ array['kaj:read', 'kaj:write'] and 'kaj:read' = any(scopes)`,
    ),
  ],
);

/** The first answer to a create request, so that repeating it creates nothing new. */
export const requestKeys = pgTable(
  'request_keys',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    accessTokenId: uuid('access_token_id').notNull(),
    key: text('key').notNull(),
    response: jsonb('response').notNull(),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [
    unique('request_keys_token_key').on(t.accessTokenId, t.key),
    foreignKey({
      name: 'request_keys_token',
      columns: [t.workspaceId, t.accessTokenId],
      foreignColumns: [accessTokens.workspaceId, accessTokens.id],
    }),
    inWorkspace(),
  ],
);

/** Work planned for a stretch of time. Planned, then active, then completed, and never back. */
export const sprints = pgTable(
  'sprints',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    name: text('name').notNull(),
    goal: text('goal'),
    startsOn: date('starts_on', { mode: 'string' }),
    endsOn: date('ends_on', { mode: 'string' }),
    state: text('state', { enum: ['planned', 'active', 'completed'] })
      .notNull()
      .default('planned'),
    completedAt: at('completed_at'),
  },
  (t) => [
    unique('sprints_workspace_id').on(t.workspaceId, t.id),
    // Claude refers to sprints by name.
    uniqueIndex('sprints_project_name').on(t.projectId, sql`lower(${t.name})`),
    uniqueIndex('sprints_one_active')
      .on(t.projectId)
      .where(sql`state = 'active'`),
    foreignKey({
      name: 'sprints_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    inWorkspace(),
    check('sprints_state', sql`state in ('planned', 'active', 'completed')`),
    check('sprints_dates_in_order', sql`ends_on >= starts_on`),
    check(
      'sprints_dates_known',
      sql`state = 'planned' or (starts_on is not null and ends_on is not null)`,
    ),
    check('sprints_completed', sql`(state = 'completed') = (completed_at is not null)`),
  ],
);

/** The points in a sprint at the end of each day it was active. Today's row is the figure so far. */
export const sprintDays = pgTable(
  'sprint_days',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    sprintId: uuid('sprint_id').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    pointsTotal: integer('points_total').notNull(),
    pointsDone: integer('points_done').notNull(),
  },
  (t) => [
    unique('sprint_days_sprint_day').on(t.sprintId, t.day),
    foreignKey({
      name: 'sprint_days_sprint',
      columns: [t.workspaceId, t.sprintId],
      foreignColumns: [sprints.workspaceId, sprints.id],
    }),
    inWorkspace(),
  ],
);

export const issues = pgTable(
  'issues',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    number: integer('number').notNull(),
    type: text('type', { enum: ['epic', 'story', 'task', 'bug', 'subtask'] }).notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    statusId: uuid('status_id').notNull(),
    priority: text('priority', { enum: ['urgent', 'high', 'medium', 'low'] })
      .notNull()
      .default('medium'),
    points: integer('points'),
    estimateMinutes: integer('estimate_minutes'),
    dueOn: date('due_on', { mode: 'string' }),
    assigneeId: uuid('assignee_id'),
    reporterId: uuid('reporter_id').notNull(),
    parentId: uuid('parent_id'),
    /** Always empty for a subtask, which is in its parent's sprint, and for an epic. */
    sprintId: uuid('sprint_id'),
    rank: byteText('rank').notNull(),
    version: integer('version').notNull().default(1),
    completedAt: at('completed_at'),
    archivedAt: at('archived_at'),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('issues_workspace_id').on(t.workspaceId, t.id),
    unique('issues_project_number').on(t.projectId, t.number),
    unique('issues_project_rank').on(t.projectId, t.rank),
    index('issues_status').on(t.projectId, t.statusId),
    index('issues_parent').on(t.parentId),
    index('issues_assignee').on(t.workspaceId, t.assigneeId),
    index('issues_sprint').on(t.sprintId),
    foreignKey({
      name: 'issues_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    foreignKey({
      name: 'issues_status_link',
      columns: [t.workspaceId, t.statusId],
      foreignColumns: [statuses.workspaceId, statuses.id],
    }),
    foreignKey({
      name: 'issues_assignee_link',
      columns: [t.workspaceId, t.assigneeId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    foreignKey({
      name: 'issues_reporter',
      columns: [t.workspaceId, t.reporterId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    foreignKey({
      name: 'issues_parent_link',
      columns: [t.workspaceId, t.parentId],
      foreignColumns: [t.workspaceId, t.id],
    }),
    foreignKey({
      name: 'issues_sprint_link',
      columns: [t.workspaceId, t.sprintId],
      foreignColumns: [sprints.workspaceId, sprints.id],
    }),
    inWorkspace(),
    check('issues_no_own_sprint', sql`sprint_id is null or type not in ('epic', 'subtask')`),
    check('issues_type', sql`type in ('epic', 'story', 'task', 'bug', 'subtask')`),
    check('issues_priority', sql`priority in ('urgent', 'high', 'medium', 'low')`),
    check('issues_points', sql`points >= 0`),
    check('issues_estimate', sql`estimate_minutes > 0`),
    // The parent's own type is checked in the service.
    check(
      'issues_nesting',
      sql`case type when 'epic' then parent_id is null when 'subtask' then parent_id is not null else true end`,
    ),
  ],
);

export const issueLabels = pgTable(
  'issue_labels',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    issueId: uuid('issue_id').notNull(),
    labelId: uuid('label_id').notNull(),
  },
  (t) => [
    unique('issue_labels_issue_label').on(t.issueId, t.labelId),
    index('issue_labels_label').on(t.labelId),
    foreignKey({
      name: 'issue_labels_issue',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }),
    foreignKey({
      name: 'issue_labels_label_link',
      columns: [t.workspaceId, t.labelId],
      foreignColumns: [labels.workspaceId, labels.id],
    }),
    inWorkspace(),
  ],
);

export const comments = pgTable(
  'comments',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    issueId: uuid('issue_id').notNull(),
    authorId: uuid('author_id').notNull(),
    body: text('body').notNull(),
    /** Set when it was written through Claude. */
    accessTokenId: uuid('access_token_id'),
    /** Set when a rule wrote it, for its author. */
    automationRuleId: uuid('automation_rule_id'),
    editedAt: at('edited_at'),
    deletedAt: at('deleted_at'),
  },
  (t) => [
    index('comments_issue').on(t.issueId, t.createdAt),
    foreignKey({
      name: 'comments_issue_link',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }),
    foreignKey({
      name: 'comments_author',
      columns: [t.workspaceId, t.authorId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    foreignKey({
      name: 'comments_rule',
      columns: [t.workspaceId, t.automationRuleId],
      foreignColumns: [automationRules.workspaceId, automationRules.id],
    }),
    foreignKey({
      name: 'comments_token',
      columns: [t.workspaceId, t.accessTokenId],
      foreignColumns: [accessTokens.workspaceId, accessTokens.id],
    }),
    inWorkspace(),
  ],
);

/**
 * Time one person spent on an issue on one day. Read it only through visibleTime() in time-access.ts,
 * because a project may keep it private.
 */
export const timeEntries = pgTable(
  'time_entries',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    issueId: uuid('issue_id').notNull(),
    userId: uuid('user_id').notNull(),
    minutes: integer('minutes').notNull(),
    workedOn: date('worked_on', { mode: 'string' }).notNull(),
    note: text('note').notNull().default(''),
    /** Set when it was logged through Claude. */
    accessTokenId: uuid('access_token_id'),
    /** Who changed or removed it last. */
    updatedBy: uuid('updated_by'),
    removedAt: at('removed_at'),
  },
  (t) => [
    index('time_entries_issue').on(t.issueId),
    index('time_entries_person').on(t.workspaceId, t.userId, t.workedOn),
    foreignKey({
      name: 'time_entries_issue_link',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }),
    foreignKey({
      name: 'time_entries_person_link',
      columns: [t.workspaceId, t.userId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    foreignKey({
      name: 'time_entries_updated_by',
      columns: [t.workspaceId, t.updatedBy],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    foreignKey({
      name: 'time_entries_token',
      columns: [t.workspaceId, t.accessTokenId],
      foreignColumns: [accessTokens.workspaceId, accessTokens.id],
    }),
    inWorkspace(),
    check('time_entries_minutes', sql`minutes between 1 and 1440`),
  ],
);

/** One person's week in one project, when the project approves timesheets. No row means open. */
export const timesheets = pgTable(
  'timesheets',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    userId: uuid('user_id').notNull(),
    /** Always a Monday. */
    weekStart: date('week_start', { mode: 'string' }).notNull(),
    status: text('status', { enum: ['open', 'submitted', 'approved', 'returned'] }).notNull(),
    submittedAt: at('submitted_at'),
    /** Who approved, returned or reopened it. */
    decidedBy: uuid('decided_by'),
    decidedAt: at('decided_at'),
    reason: text('reason'),
  },
  (t) => [
    unique('timesheets_project_person_week').on(t.projectId, t.userId, t.weekStart),
    foreignKey({
      name: 'timesheets_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    foreignKey({
      name: 'timesheets_person',
      columns: [t.workspaceId, t.userId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    foreignKey({
      name: 'timesheets_decided_by',
      columns: [t.workspaceId, t.decidedBy],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
    check('timesheets_status', sql`status in ('open', 'submitted', 'approved', 'returned')`),
    check('timesheets_monday', sql`extract(isodow from week_start) = 1`),
    check('timesheets_not_own', sql`decided_by <> user_id`),
    check('timesheets_decided', sql`status <> 'approved' or decided_by is not null`),
    check('timesheets_reason', sql`status <> 'returned' or reason is not null`),
  ],
);

/**
 * When one thing happens, if all conditions are true, do these actions. trigger, conditions and
 * actions follow the schemas in contract/ and hold ids, so renaming a status breaks nothing.
 */
export const automationRules = pgTable(
  'automation_rules',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    name: text('name').notNull(),
    /** Rules run in this order. */
    position: integer('position').notNull(),
    trigger: jsonb('trigger').$type<RuleTrigger>().notNull(),
    conditions: jsonb('conditions').$type<RuleCondition[]>().notNull(),
    actions: jsonb('actions').$type<RuleAction[]>().notNull(),
    enabled: boolean('enabled').notNull(),
    /** Since when. What happened before doesn't start it. */
    enabledAt: at('enabled_at'),
    /** Whoever turned it on or last changed it. It never does what they can't do now. */
    actsFor: uuid('acts_for').notNull(),
    changedAt: at('changed_at').notNull().defaultNow(),
    /** Kaj turned it off: its person can't any more, a status is gone, or it kept being refused. */
    pausedReason: text('paused_reason', { enum: ['person', 'status', 'failures'] }),
    pausedAt: at('paused_at'),
    /** Refusals in a row. */
    failures: integer('failures').notNull().default(0),
    version: integer('version').notNull().default(1),
    /** Kept, because history points to it. */
    removedAt: at('removed_at'),
  },
  (t) => [
    unique('automation_rules_workspace_id').on(t.workspaceId, t.id),
    index('automation_rules_project').on(t.projectId, t.position),
    index('automation_rules_person').on(t.workspaceId, t.actsFor),
    foreignKey({
      name: 'automation_rules_project_link',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    foreignKey({
      name: 'automation_rules_acts_for',
      columns: [t.workspaceId, t.actsFor],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
    check('automation_rules_reason', sql`paused_reason in ('person', 'status', 'failures')`),
    check('automation_rules_paused', sql`(paused_reason is null) = (paused_at is null)`),
    check(
      'automation_rules_on',
      sql`not enabled or (enabled_at is not null and paused_at is null)`,
    ),
    check('automation_rules_removed', sql`removed_at is null or not enabled`),
  ],
);

/** What a rule did about one event. Kept for 90 days. Holds ids and field names, never titles. */
export const automationRuns = pgTable(
  'automation_runs',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    ruleId: uuid('rule_id').notNull(),
    issueId: uuid('issue_id').notNull(),
    /** What happened. With the rule it is unique, so a repeated job does nothing. */
    eventId: uuid('event_id').notNull(),
    /** Shared by rules that started each other. */
    chainId: uuid('chain_id').notNull(),
    step: integer('step').notNull(),
    result: text('result', { enum: ['done', 'nothing', 'refused', 'stopped'] }).notNull(),
    details: jsonb('details').$type<RunDetails>().notNull(),
  },
  (t) => [
    unique('automation_runs_rule_event').on(t.ruleId, t.eventId),
    index('automation_runs_rule').on(t.ruleId, t.createdAt),
    index('automation_runs_workspace').on(t.workspaceId, t.createdAt),
    index('automation_runs_chain').on(t.chainId),
    foreignKey({
      name: 'automation_runs_rule_link',
      columns: [t.workspaceId, t.ruleId],
      foreignColumns: [automationRules.workspaceId, automationRules.id],
    }),
    foreignKey({
      name: 'automation_runs_issue',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }),
    inWorkspace(),
    check('automation_runs_result', sql`result in ('done', 'nothing', 'refused', 'stopped')`),
  ],
);

export const activity = pgTable(
  'activity',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    /** Empty for changes to the workspace itself. */
    projectId: uuid('project_id'),
    issueId: uuid('issue_id'),
    actorId: uuid('actor_id').notNull(),
    /** Set when the change came through Claude. */
    accessTokenId: uuid('access_token_id'),
    /** Set when it happened on GitHub. The person is then the one who connected the account. */
    githubInstallationId: uuid('github_installation_id'),
    /** Set when a rule did it. The person is then the one it acts for. */
    automationRuleId: uuid('automation_rule_id'),
    requestId: uuid('request_id').notNull(),
    action: text('action').notNull(),
    field: text('field'),
    oldValue: jsonb('old_value'),
    newValue: jsonb('new_value'),
  },
  (t) => [
    index('activity_project').on(t.workspaceId, t.projectId, t.createdAt),
    index('activity_issue').on(t.issueId, t.createdAt),
    foreignKey({
      name: 'activity_issue_link',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }),
    foreignKey({
      name: 'activity_project_link',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    foreignKey({
      name: 'activity_actor',
      columns: [t.workspaceId, t.actorId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    foreignKey({
      name: 'activity_github',
      columns: [t.workspaceId, t.githubInstallationId],
      foreignColumns: [githubInstallations.workspaceId, githubInstallations.id],
    }),
    foreignKey({
      name: 'activity_rule',
      columns: [t.workspaceId, t.automationRuleId],
      foreignColumns: [automationRules.workspaceId, automationRules.id],
    }),
    foreignKey({
      name: 'activity_token',
      columns: [t.workspaceId, t.accessTokenId],
      foreignColumns: [accessTokens.workspaceId, accessTokens.id],
    }),
    inWorkspace(),
  ],
);

/**
 * Work that happens after a request. A job is saved with the change that needs it, so neither exists
 * without the other. It holds ids only, never titles or text.
 */
export const jobs = pgTable(
  'jobs',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    kind: text('kind').notNull(),
    payload: jsonb('payload').$type<Record<string, string | number>>().notNull(),
    /** Not before this. Later after each error. */
    runAt: at('run_at').notNull().defaultNow(),
    /** A worker has it until then. If the server stops, it is free again after that. */
    takenUntil: at('taken_until'),
    attempts: integer('attempts').notNull().default(0),
    finishedAt: at('finished_at'),
    /** Given up. It stays here, to be counted. */
    failedAt: at('failed_at'),
  },
  (t) => [
    index('jobs_waiting')
      .on(t.runAt)
      .where(sql`finished_at is null and failed_at is null`),
    inWorkspace(),
    check('jobs_one_ending', sql`finished_at is null or failed_at is null`),
  ],
);

/** GitHub's own numbers are larger than an integer. */
const githubId = (name: string) => bigint(name, { mode: 'number' });

/** A GitHub account that a workspace connected. One installation belongs to one workspace. */
export const githubInstallations = pgTable(
  'github_installations',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    installationId: githubId('installation_id').notNull().unique(),
    accountName: text('account_name').notNull(),
    /** User, Organization or Enterprise, as GitHub calls them. Its settings page depends on it. */
    accountType: text('account_type').notNull(),
    connectedBy: uuid('connected_by').notNull(),
    /** When Kaj last asked GitHub about it. An answer that was asked for earlier is out of date. */
    readAt: at('read_at').notNull().defaultNow(),
    /** Paused by its owner on GitHub. */
    suspendedAt: at('suspended_at'),
    /** Disconnected here, or uninstalled on GitHub. */
    removedAt: at('removed_at'),
  },
  (t) => [
    unique('github_installations_workspace_id').on(t.workspaceId, t.id),
    foreignKey({
      name: 'github_installations_connected_by',
      columns: [t.workspaceId, t.connectedBy],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
  ],
);

export const githubRepositories = pgTable(
  'github_repositories',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    githubInstallationId: uuid('github_installation_id').notNull(),
    githubId: githubId('github_id').notNull(),
    /** With its account, such as shebok-health/order-service. */
    name: text('name').notNull(),
    private: boolean('private').notNull(),
    /** When its open pull requests were last read. Empty when they must be read again. */
    readAt: at('read_at'),
    /** Kaj can't read it any more. */
    removedAt: at('removed_at'),
  },
  (t) => [
    unique('github_repositories_workspace_id').on(t.workspaceId, t.id),
    unique('github_repositories_github_id').on(t.workspaceId, t.githubId),
    index('github_repositories_installation').on(t.githubInstallationId),
    foreignKey({
      name: 'github_repositories_installation_link',
      columns: [t.workspaceId, t.githubInstallationId],
      foreignColumns: [githubInstallations.workspaceId, githubInstallations.id],
    }),
    inWorkspace(),
  ],
);

/** Which repositories a project uses. One repository can serve several projects. */
export const projectRepositories = pgTable(
  'project_repositories',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    repositoryId: uuid('repository_id').notNull(),
  },
  (t) => [
    unique('project_repositories_project_repository').on(t.projectId, t.repositoryId),
    index('project_repositories_repository').on(t.repositoryId),
    foreignKey({
      name: 'project_repositories_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    foreignKey({
      name: 'project_repositories_link',
      columns: [t.workspaceId, t.repositoryId],
      foreignColumns: [githubRepositories.workspaceId, githubRepositories.id],
    }),
    inWorkspace(),
  ],
);

/** How a pull request was when Kaj last read it. Its description is only searched for keys, and not kept. */
export const pullRequests = pgTable(
  'pull_requests',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    repositoryId: uuid('repository_id').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    branch: text('branch').notNull(),
    baseBranch: text('base_branch').notNull(),
    author: text('author').notNull(),
    state: text('state', { enum: ['draft', 'open', 'merged', 'closed'] }).notNull(),
    review: text('review', { enum: ['none', 'waiting', 'approved', 'changes'] }).notNull(),
    checks: text('checks', { enum: ['none', 'running', 'passed', 'failed'] }).notNull(),
    fromFork: boolean('from_fork').notNull(),
    headCommit: text('head_commit').notNull(),
    /** Can be more than the commits that are kept. GitHub gives at most 250. */
    commitCount: integer('commit_count').notNull(),
    openedAt: at('opened_at').notNull(),
    mergedAt: at('merged_at'),
    closedAt: at('closed_at'),
    githubUpdatedAt: at('github_updated_at').notNull(),
    /** From before GitHub was asked. An answer that was asked for earlier is out of date. */
    readAt: at('read_at').notNull(),
    checksReadAt: at('checks_read_at').notNull(),
    /** When the results of its earlier commits were read. Empty until then, which happens once. */
    triesReadAt: at('tries_read_at'),
  },
  (t) => [
    unique('pull_requests_workspace_id').on(t.workspaceId, t.id),
    unique('pull_requests_number').on(t.repositoryId, t.number),
    index('pull_requests_commit').on(t.repositoryId, t.headCommit),
    foreignKey({
      name: 'pull_requests_repository',
      columns: [t.workspaceId, t.repositoryId],
      foreignColumns: [githubRepositories.workspaceId, githubRepositories.id],
    }),
    inWorkspace(),
    check('pull_requests_state', sql`state in ('draft', 'open', 'merged', 'closed')`),
    check('pull_requests_review', sql`review in ('none', 'waiting', 'approved', 'changes')`),
    check('pull_requests_checks', sql`checks in ('none', 'running', 'passed', 'failed')`),
  ],
);

export const pullRequestCommits = pgTable(
  'pull_request_commits',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    pullRequestId: uuid('pull_request_id').notNull(),
    /** Oldest first, as GitHub gives them. */
    position: integer('position').notNull(),
    sha: text('sha').notNull(),
    /** The first line only. */
    message: text('message').notNull(),
    author: text('author').notNull(),
    committedAt: at('committed_at').notNull(),
  },
  (t) => [
    unique('pull_request_commits_position').on(t.pullRequestId, t.position),
    foreignKey({
      name: 'pull_request_commits_link',
      columns: [t.workspaceId, t.pullRequestId],
      foreignColumns: [pullRequests.workspaceId, pullRequests.id],
    }),
    inWorkspace(),
  ],
);

/**
 * How each commit did: its tests ended, or a reviewer wanted changes. GitHub only says how a pull
 * request is now, so without this nobody could tell whether it was right the first time.
 */
export const pullRequestTries = pgTable(
  'pull_request_tries',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    pullRequestId: uuid('pull_request_id').notNull(),
    /** Can be one that is no longer in the branch, because it was rewritten. */
    commit: text('commit').notNull(),
    result: text('result', { enum: ['passed', 'failed', 'changes'] }).notNull(),
    happenedAt: at('happened_at').notNull(),
  },
  (t) => [
    unique('pull_request_tries_commit').on(t.pullRequestId, t.commit),
    foreignKey({
      name: 'pull_request_tries_link',
      columns: [t.workspaceId, t.pullRequestId],
      foreignColumns: [pullRequests.workspaceId, pullRequests.id],
    }),
    inWorkspace(),
    check('pull_request_tries_result', sql`result in ('passed', 'failed', 'changes')`),
  ],
);

/** Neither mark means that the issue's key was found in the pull request. */
export const issuePullRequests = pgTable(
  'issue_pull_requests',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    issueId: uuid('issue_id').notNull(),
    pullRequestId: uuid('pull_request_id').notNull(),
    /** Stays, whatever the pull request says. */
    addedByHand: boolean('added_by_hand').notNull().default(false),
    /** Hidden, and kept so that the key doesn't bring it back. */
    removedByHand: boolean('removed_by_hand').notNull().default(false),
  },
  (t) => [
    unique('issue_pull_requests_pair').on(t.issueId, t.pullRequestId),
    index('issue_pull_requests_pull_request').on(t.pullRequestId),
    foreignKey({
      name: 'issue_pull_requests_issue',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }),
    foreignKey({
      name: 'issue_pull_requests_link',
      columns: [t.workspaceId, t.pullRequestId],
      foreignColumns: [pullRequests.workspaceId, pullRequests.id],
    }),
    inWorkspace(),
    check('issue_pull_requests_marks', sql`not (added_by_hand and removed_by_hand)`),
  ],
);

/** An admin who is on GitHub right now, connecting an account. Each row works once. */
export const githubSignIns = pgTable(
  'github_sign_ins',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    userId: uuid('user_id').notNull(),
    /** The "state" that GitHub gives back. */
    stateHash: text('state_hash').notNull().unique(),
    /** The browser that started it. */
    sessionHash: text('session_hash').notNull(),
    /** Set while they sign in to prove who they are, for the one that they just chose. */
    installationId: githubId('installation_id'),
    /** They sign in without naming one, and Kaj looks for what waits for them. */
    finding: boolean('finding').notNull().default(false),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [
    foreignKey({
      name: 'github_sign_ins_person',
      columns: [t.workspaceId, t.userId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
  ],
);

/** One row for each workspace that has opened the page. Without one, AI is off. */
export const aiSettings = pgTable(
  'ai_settings',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId()
      .references(() => workspaces.id)
      .unique(),
    enabled: boolean('enabled').notNull().default(false),
    /** Its OpenRouter key. See services/ai/key.ts. Never in an answer, a log or an export. */
    keyEncrypted: text('key_encrypted'),
    keySetBy: uuid('key_set_by'),
    keySetAt: at('key_set_at'),
    monthlyLimitCents: integer('monthly_limit_cents').notNull().default(500),
    /** Empty where Kaj's own choice for each job is used. */
    models: jsonb('models').$type<OwnChoice>().notNull().default({}),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'ai_settings_key_set_by',
      columns: [t.workspaceId, t.keySetBy],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
    check('ai_settings_on', sql`not enabled or key_encrypted is not null`),
    check(
      'ai_settings_key',
      sql`(key_encrypted is null) = (key_set_by is null) and (key_encrypted is null) = (key_set_at is null)`,
    ),
    check('ai_settings_limit', sql`monthly_limit_cents between 0 and 100000`),
  ],
);

/** What was asked and what it cost. Never the text or the answer. */
export const aiRequests = pgTable(
  'ai_requests',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    userId: uuid('user_id').notNull(),
    job: text('job').notNull(),
    model: text('model').notNull(),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    /** Dollars. The most it can cost while it is waiting, or if nobody knows. */
    cost: numeric('cost', { precision: 14, scale: 10 }).notNull(),
    result: text('result', { enum: ['waiting', 'done', 'shape', 'refused', 'failed'] }).notNull(),
    milliseconds: integer('milliseconds'),
  },
  (t) => [
    index('ai_requests_month').on(t.workspaceId, t.createdAt),
    foreignKey({
      name: 'ai_requests_person',
      columns: [t.workspaceId, t.userId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
    check('ai_requests_cost', sql`cost >= 0`),
    check('ai_requests_result', sql`result in ('waiting', 'done', 'shape', 'refused', 'failed')`),
  ],
);

/** Answers that were paid for once, found by a keyed hash of the question. Kept for 30 days. */
export const aiAnswers = pgTable(
  'ai_answers',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    fingerprint: text('fingerprint').notNull(),
    job: text('job').notNull(),
    answer: jsonb('answer').notNull(),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [
    unique('ai_answers_question').on(t.workspaceId, t.fingerprint),
    index('ai_answers_expires').on(t.expiresAt),
    inWorkspace(),
  ],
);

// The workspace of these two isn't known yet when a message arrives. Like sessions, the app reaches
// them only through functions.

/** Messages that were received, so that one sent twice does nothing. Kept for 7 days. */
export const githubDeliveries = pgTable('github_deliveries', {
  id: uuid('id').primaryKey(),
  createdAt: createdAt(),
}).enableRLS();

/**
 * Who installed the app, according to GitHub's signed message, and who had asked an owner for it. Kept
 * for a day, to connect with, or for 30 days when someone had asked, because they weren't there.
 */
export const githubNewInstallations = pgTable('github_new_installations', {
  installationId: githubId('installation_id').primaryKey(),
  createdAt: createdAt(),
  accountName: text('account_name').notNull(),
  installedBy: githubId('installed_by').notNull(),
  requestedBy: githubId('requested_by'),
}).enableRLS();

/**
 * A project drafted from documents, for the person who made it, until it is created, discarded or 7
 * days old. The files are never here, and neither is their text: only the sentences that the draft
 * names as its sources.
 */
/** Files that people added to issues. Their bytes are in S3 or on a disk, under the ids of the row. */
export const attachments = pgTable(
  'attachments',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    projectId: uuid('project_id').notNull(),
    /** Empty while its issue is still being written. */
    issueId: uuid('issue_id'),
    addedBy: uuid('added_by').notNull(),
    name: text('name').notNull(),
    /** From its content, not from what the browser said. Empty until the first part is here. */
    type: text('type'),
    bytes: integer('bytes').notNull(),
    /** Parts come in order. With the last one, the file is ready. */
    partsReceived: integer('parts_received').notNull().default(0),
    /** What the storage needs to put the parts together. Empty for a file in one part, and once it is ready. */
    upload: jsonb('upload').$type<{ id: string; tags: string[] }>(),
    readyAt: at('ready_at'),
    removedAt: at('removed_at'),
    removedBy: uuid('removed_by'),
  },
  (t) => [
    index('attachments_issue').on(t.issueId, t.createdAt),
    foreignKey({
      name: 'attachments_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    foreignKey({
      name: 'attachments_issue_link',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }),
    foreignKey({
      name: 'attachments_person',
      columns: [t.workspaceId, t.addedBy],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    foreignKey({
      name: 'attachments_remover',
      columns: [t.workspaceId, t.removedBy],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    inWorkspace(),
    check('attachments_bytes', sql`bytes > 0`),
    check('attachments_ready', sql`ready_at is null or type is not null`),
    check('attachments_removed', sql`(removed_at is null) = (removed_by is null)`),
  ],
);

export const projectDrafts = pgTable(
  'project_drafts',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    createdBy: uuid('created_by').notNull(),
    name: text('name').notNull(),
    key: text('key').notNull(),
    state: text('state').$type<'reading' | 'ready' | 'failed'>().notNull().default('reading'),
    /** Kaj's own words for people. */
    problem: text('problem'),
    draft: jsonb('draft').$type<z.infer<typeof draftedProject>>(),
    choices: jsonb('choices')
      .$type<z.infer<typeof draftChoices>>()
      .notNull()
      .default({ unticked: [], added: [], dismissed: [], answers: {} }),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [
    foreignKey({
      name: 'project_drafts_person',
      columns: [t.workspaceId, t.createdBy],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    index('project_drafts_expires').on(t.expiresAt),
    index('project_drafts_mine').on(t.workspaceId, t.createdBy),
    inWorkspace(),
    check('project_drafts_state', sql`state in ('reading', 'ready', 'failed')`),
    check('project_drafts_draft', sql`(state = 'ready') = (draft is not null)`),
    check('project_drafts_problem', sql`(state = 'failed') = (problem is not null)`),
  ],
);

/**
 * A project file that an admin is importing. It is only for that admin, and gone a day later, whatever
 * happened. What the preview shows is kept, so that the file is read once.
 */
export const projectImports = pgTable(
  'project_imports',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    createdBy: uuid('created_by').notNull(),
    bytes: integer('bytes').notNull(),
    partsReceived: integer('parts_received').notNull().default(0),
    state: text('state', { enum: ['receiving', 'ready', 'importing', 'done', 'failed'] })
      .notNull()
      .default('receiving'),
    /** Kaj's own words for people. */
    problem: text('problem'),
    summary: jsonb('summary').$type<ImportSummary>(),
    choices: jsonb('choices').$type<ImportChoices>(),
    /** The project it became. */
    projectId: uuid('project_id'),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [
    unique('project_imports_workspace_id').on(t.workspaceId, t.id),
    index('project_imports_expires').on(t.expiresAt),
    foreignKey({
      name: 'project_imports_person',
      columns: [t.workspaceId, t.createdBy],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }),
    foreignKey({
      name: 'project_imports_project',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    inWorkspace(),
    check(
      'project_imports_state',
      sql`state in ('receiving', 'ready', 'importing', 'done', 'failed')`,
    ),
    check('project_imports_done', sql`(state = 'done') = (project_id is not null)`),
    check('project_imports_failed', sql`state <> 'failed' or problem is not null`),
    check('project_imports_read', sql`state in ('receiving', 'failed') or summary is not null`),
  ],
);

/** The file itself, as it came. Not with the attachments, because a Kaj without those can import too. */
export const projectImportParts = pgTable(
  'project_import_parts',
  {
    id: id(),
    createdAt: createdAt(),
    workspaceId: workspaceId().references(() => workspaces.id),
    importId: uuid('import_id').notNull(),
    part: integer('part').notNull(),
    bytes: byteArray('bytes').notNull(),
  },
  (t) => [
    unique('project_import_parts_part').on(t.importId, t.part),
    foreignKey({
      name: 'project_import_parts_import',
      columns: [t.workspaceId, t.importId],
      foreignColumns: [projectImports.workspaceId, projectImports.id],
    }).onDelete('cascade'),
    inWorkspace(),
  ],
);
