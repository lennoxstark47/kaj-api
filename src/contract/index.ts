import { z } from 'zod';

/** What the API accepts and returns. The web app's types are generated from these. */

export const workspaceRole = z.enum(['admin', 'member']);
export const projectRole = z.enum(['viewer', 'developer', 'manager']);
export const theme = z.enum(['system', 'light', 'dark']);

export const issueType = z.enum(['epic', 'story', 'task', 'bug', 'subtask']);
export const priority = z.enum(['urgent', 'high', 'medium', 'low']);
export const statusCategory = z.enum(['todo', 'active', 'done']);

const id = z.uuid();
const when = z.iso.datetime();
const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email('Enter an email address, such as priya@example.com'));
const personName = z.string().trim().min(1, 'Enter a name').max(100, 'Use 100 characters or fewer');
const projectName = z
  .string()
  .trim()
  .min(1, 'Enter a project name')
  .max(80, 'Use 80 characters or fewer');
const newPassword = z
  .string()
  .min(10, 'Use at least 10 characters')
  .max(200, 'Use 200 characters or fewer');
const linkToken = z.string().min(1).max(200);

// PostgreSQL can't store this character.
const storable = (text: string) => !text.includes('\0');
const issueTitle = z
  .string()
  .overwrite((text) => text.replace(/\s+/g, ' ').trim())
  .min(1, 'Enter a title')
  .max(255, 'Use 255 characters or fewer')
  .refine(storable, 'Remove the hidden character');
const longText = (max: number) =>
  z
    .string()
    .max(max, `Use ${max.toLocaleString('en')} characters or fewer`)
    .refine(storable, 'Remove the hidden character');
const issueKey = z.string().trim().toUpperCase().max(30);
const issueFields = z.object({
  type: issueType,
  title: issueTitle,
  description: longText(50_000),
  statusId: id,
  priority,
  points: z
    .int('Enter a whole number')
    .min(0, 'Enter 0 or more')
    .max(999, 'Enter 999 or less')
    .nullable(),
  dueOn: z.iso.date('Enter a date').nullable(),
  assigneeId: id.nullable(),
  /** An epic for a story, task or bug. A story, task or bug for a subtask. */
  parent: issueKey.nullable(),
  labels: z
    .array(
      z
        .string()
        .overwrite((text) => text.replace(/\s+/g, ' ').trim())
        .min(1, 'Enter a label')
        .max(40, 'Use 40 characters or fewer for a label')
        .refine(storable, 'Remove the hidden character'),
    )
    .max(20, 'Use 20 labels or fewer'),
});
/** The same rules for the tools Claude uses. */
export const issueText = {
  title: issueFields.shape.title,
  description: issueFields.shape.description,
  points: issueFields.shape.points,
  dueOn: issueFields.shape.dueOn,
  label: issueFields.shape.labels.element,
};
const version = z.int().min(1);

// Requests
export const createIssueBody = issueFields
  .partial()
  .required({ type: true, title: true })
  .extend({ project: z.string().trim().max(10) });
export const updateIssueBody = issueFields
  .partial()
  .extend({ version })
  .refine((body) => Object.keys(body).length > 1, 'Send something to change');
/** Placed just after or just before another issue. With neither, its order stays the same. */
export const moveIssueBody = z
  .object({ version, statusId: id, after: issueKey, before: issueKey })
  .partial({ after: true, before: true })
  .refine((body) => !(body.after && body.before), 'Send after or before, not both');
export const commentBody = z.object({
  body: longText(20_000).refine((text) => text.trim() !== '', 'Write a comment'),
});
export const boardQuery = z.object({
  /** Separated by commas. Epics and subtasks are left out unless asked for. */
  types: z
    .string()
    .default('story,task,bug')
    .transform((text) => text.split(','))
    .pipe(z.array(issueType)),
});
export const projectActivityQuery = z.object({
  by: z.enum(['everyone', 'people', 'claude']).default('everyone'),
  change: z.enum(['any', 'created', 'status', 'details', 'comments', 'archived']).default('any'),
  /** How far back to look. Leave out for everything. */
  days: z.coerce.number().int().min(1).max(365).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  after: id.optional(),
});
export const issueActivityQuery = z.object({
  show: z.enum(['all', 'comments', 'history']).default('all'),
  limit: z.coerce.number().int().min(1).max(500).default(50),
});
export const signInBody = z.object({
  email,
  password: z.string().min(1, 'Enter your password').max(200),
});
export const updateMeBody = z
  .object({ name: personName, theme })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send something to change');
export const resetRequestBody = z.object({ email });
export const tokenBody = z.object({ token: linkToken });
export const resetPasswordBody = z.object({ token: linkToken, password: newPassword });
export const inviteBody = z.object({ email, role: workspaceRole });
/** A new person sends a name and chooses a password. Someone with an account sends their password. */
export const acceptInvitationBody = z.object({
  token: linkToken,
  name: personName.optional(),
  password: z.string().min(1, 'Enter a password').max(200),
});
export const updateMemberBody = z
  .object({ role: workspaceRole, active: z.boolean() })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send something to change');
export const createProjectBody = z.object({
  name: projectName,
  key: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/, 'Use 2 to 10 letters or numbers, starting with a letter'),
});
export const updateProjectBody = z
  .object({ name: projectName, archived: z.boolean() })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send something to change');
export const projectMemberBody = z.object({ role: projectRole });
export const updateWorkspaceBody = z.object({ mcpEnabled: z.boolean() });
export const createTokenBody = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(60, 'Use 60 characters or fewer'),
  /** False for a token that can only read. */
  canChange: z.boolean(),
  expiresInDays: z.int().min(1).max(365).default(90),
});
export const listProjectsQuery = z.object({
  archived: z.enum(['true', 'false']).default('false'),
});

export const newPasswordRule = newPassword;

// Responses
export const me = z.object({ id, email: z.string(), name: z.string(), theme });
export const workspaceSummary = z.object({
  slug: z.string(),
  name: z.string(),
  role: workspaceRole,
});
export const workspace = workspaceSummary.extend({
  permissions: z.array(z.string()),
  /** Whether Claude may connect. */
  mcpEnabled: z.boolean(),
});
export const accessToken = z.object({
  id,
  name: z.string(),
  canChange: z.boolean(),
  createdAt: when,
  lastUsedAt: when.nullable(),
  expiresAt: when,
  expired: z.boolean(),
});
/** The token itself is shown once. Only its hash is kept. */
export const newAccessToken = accessToken.extend({ token: z.string() });
export const invitationPreview = z.object({
  workspaceName: z.string(),
  email: z.string(),
  hasAccount: z.boolean(),
});
export const accepted = z.object({ workspace: z.string() });
export const invitation = z.object({
  id,
  email: z.string(),
  role: workspaceRole,
  createdAt: when,
  expiresAt: when,
  expired: z.boolean(),
});
/** The link is shown once. Only its hash is kept. */
export const newInvitation = invitation.extend({ url: z.string(), emailed: z.boolean() });
export const member = z.object({
  id,
  name: z.string(),
  /** Your own, or everyone's if you can manage members. */
  email: z.string().optional(),
  role: workspaceRole,
  active: z.boolean(),
});
const person = z.object({ id, name: z.string() });
const status = z.object({ id, name: z.string(), category: statusCategory });
export const projectSummary = z.object({
  id,
  key: z.string(),
  name: z.string(),
  lead: person,
  archived: z.boolean(),
  createdAt: when,
  /** What you can do in it, as when reading one project. */
  permissions: z.array(z.string()),
  openIssues: z.number().int(),
  lastChange: z.object({
    at: when,
    action: z.string(),
    by: z.string(),
    throughClaude: z.boolean(),
  }),
});
export const project = z.object({
  id,
  key: z.string(),
  name: z.string(),
  lead: person,
  archived: z.boolean(),
  createdAt: when,
  /** Your role here. Empty for an admin who isn't a member. */
  role: projectRole.nullable(),
  permissions: z.array(z.string()),
  statuses: z.array(status),
  epics: z.array(z.object({ key: z.string(), title: z.string() })),
  labels: z.array(z.string()),
});
/** Set for 24 hours when the latest change came through Claude, until a person changes the issue. */
const claudeMark = z.object({
  action: z.enum(['created', 'moved', 'updated', 'restored']),
  at: when,
  /** Whose Claude it was. */
  by: z.string(),
});
/** What a card needs. Short, because a board can hold hundreds. */
export const card = z.object({
  key: z.string(),
  type: issueType,
  title: z.string(),
  priority,
  points: z.number().nullable(),
  dueOn: z.string().nullable(),
  assignee: person.nullable(),
  parent: z.object({ key: z.string(), title: z.string() }).nullable(),
  version: z.number(),
  comments: z.number(),
  subtasks: z.object({ done: z.number(), total: z.number() }),
  claude: claudeMark.nullable(),
});
export const board = z.object({
  /** False for a project where nothing has been created yet. */
  hasIssues: z.boolean(),
  columns: z.array(status.extend({ issues: z.array(card) })),
});
export const issue = z.object({
  id,
  key: z.string(),
  project: z.object({ key: z.string(), name: z.string() }),
  type: issueType,
  title: z.string(),
  description: z.string(),
  status,
  priority,
  points: z.number().nullable(),
  dueOn: z.string().nullable(),
  assignee: person.nullable(),
  reporter: person,
  parent: z.object({ key: z.string(), title: z.string(), type: issueType }).nullable(),
  labels: z.array(z.string()),
  /** Subtasks, or the issues in an epic. Archived ones are left out. */
  children: z.array(
    z.object({
      key: z.string(),
      type: issueType,
      title: z.string(),
      status,
      assignee: person.nullable(),
      claude: claudeMark.nullable(),
    }),
  ),
  version: z.number(),
  archived: z.boolean(),
  createdAt: when,
  completedAt: when.nullable(),
  lastChange: z.object({ at: when, by: person, throughClaude: z.boolean() }),
  permissions: z.array(z.string()),
});
const entry = z.object({ id, at: when, by: person, throughClaude: z.boolean() });
export const comment = entry.extend({
  kind: z.literal('comment'),
  body: z.string(),
  editedAt: when.nullable(),
  /** Whether you wrote it, so may edit or delete it. */
  own: z.boolean(),
});
export const issueActivity = z.object({
  entries: z.array(
    z.discriminatedUnion('kind', [
      comment,
      entry.extend({
        kind: z.literal('change'),
        action: z.string(),
        field: z.string().nullable(),
        oldValue: z.unknown(),
        newValue: z.unknown(),
      }),
    ]),
  ),
  /** Older entries exist. Ask again with a higher limit. */
  more: z.boolean(),
});
export const projectActivity = z.object({
  /** Newest first. */
  changes: z.array(
    entry.extend({
      /** The token it came through, to group one Claude's changes. Empty for a person's own. */
      tokenId: id.nullable(),
      action: z.string(),
      field: z.string().nullable(),
      oldValue: z.unknown(),
      newValue: z.unknown(),
      issue: z.object({ key: z.string(), type: issueType, title: z.string() }).nullable(),
      /** Who was added, changed or removed, when the change is about a member. */
      about: person.nullable(),
    }),
  ),
  /** Send as "after" for older changes. Empty when there are none. */
  next: id.nullable(),
});
export const projectMember = z.object({
  id,
  name: z.string(),
  role: projectRole,
  workspaceRole,
});
export const apiError = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()),
  }),
});

export type WorkspaceRole = z.infer<typeof workspaceRole>;
export type IssueType = z.infer<typeof issueType>;
export type ProjectRole = z.infer<typeof projectRole>;
