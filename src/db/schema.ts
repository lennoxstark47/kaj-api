import { sql, type SQL } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Every tenant table has workspace_id, a policy, and links that include workspace_id.
 * After adding a table, list it in grants.ts or migrating fails.
 */

const id = () => uuid('id').primaryKey().defaultRandom();
const at = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => at('created_at').notNull().defaultNow();
const workspaceId = () => uuid('workspace_id').notNull();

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
  },
  (t) => [
    unique('memberships_workspace_user').on(t.workspaceId, t.userId),
    index('memberships_user').on(t.userId),
    inWorkspace(),
    check('memberships_role', sql`role in ('admin', 'member')`),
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
  },
  (t) => [
    unique('statuses_workspace_id').on(t.workspaceId, t.id),
    index('statuses_project').on(t.projectId, t.position),
    foreignKey({
      name: 'statuses_project_link',
      columns: [t.workspaceId, t.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }),
    inWorkspace(),
    check('statuses_category', sql`category in ('todo', 'active', 'done')`),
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
    actorId: uuid('actor_id').notNull(),
    /** Set when the change came through Claude. Linked to access_tokens in phase 3. */
    accessTokenId: uuid('access_token_id'),
    requestId: uuid('request_id').notNull(),
    action: text('action').notNull(),
    field: text('field'),
    oldValue: jsonb('old_value'),
    newValue: jsonb('new_value'),
  },
  (t) => [
    index('activity_project').on(t.workspaceId, t.projectId, t.createdAt),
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
    inWorkspace(),
  ],
);
