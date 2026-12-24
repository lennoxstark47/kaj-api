import { z } from 'zod';

/** What the API accepts and returns. The web app's types are generated from these. */

export const workspaceRole = z.enum(['admin', 'member']);
export const projectRole = z.enum(['viewer', 'developer', 'manager']);
export const theme = z.enum(['system', 'light', 'dark']);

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

// Requests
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
export const workspace = workspaceSummary.extend({ permissions: z.array(z.string()) });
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
  /** Only for people who can manage members. */
  email: z.string().optional(),
  role: workspaceRole,
  active: z.boolean(),
});
const person = z.object({ id, name: z.string() });
export const projectSummary = z.object({
  id,
  key: z.string(),
  name: z.string(),
  lead: person,
  archived: z.boolean(),
  createdAt: when,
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
  statuses: z.array(
    z.object({ id, name: z.string(), category: z.enum(['todo', 'active', 'done']) }),
  ),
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
export type ProjectRole = z.infer<typeof projectRole>;
