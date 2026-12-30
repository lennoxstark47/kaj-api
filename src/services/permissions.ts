import type { ProjectRole, WorkspaceRole } from '../contract/index.js';
import type { Ctx } from './context.js';
import { forbidden } from './errors.js';

/**
 * The one table of who can do what. It follows "People and roles" in the requirements.
 * Nothing outside this file may compare role names. Anything not listed is refused.
 */

const workspacePermissions = {
  'workspace.view': ['member', 'admin'],
  'people.view': ['member', 'admin'],
  'project.create': ['member', 'admin'],
  'people.manage': ['admin'],
  'token.manage_own': ['member', 'admin'],
  'workspace.rename': ['admin'],
  'workspace.export': ['admin'],
  // The file has everyone's time and comments, and importing one adds people.
  'project.export': ['admin'],
  'project.import': ['admin'],
  'workspace.mcp': ['admin'],
  'workspace.integrations': ['admin'],
  'project.view_all': ['admin'],
} as const satisfies Record<string, readonly WorkspaceRole[]>;

/** Workspace admins have every one of these in every project. */
const projectPermissions = {
  'project.view': ['viewer', 'developer', 'manager'],
  'comment.create': ['viewer', 'developer', 'manager'],
  'issue.write': ['developer', 'manager'],
  // Your own files come with writing issues. Those of others are for whoever runs the project.
  'attachment.delete_any': ['manager'],
  // Pull requests and their commits. A viewer is often a client, and their titles aren't for them.
  'development.view': ['developer', 'manager'],
  // Who could take an issue, from how others like it went. It tells about colleagues and pull requests.
  'suggestion.view': ['developer', 'manager'],
  // Anything that spends tokens. The workspace pays for it, and the text goes to a model.
  'ai.use': ['developer', 'manager'],
  // A card that moves by itself shouldn't be a mystery to those who work on it.
  'automation.view': ['developer', 'manager'],
  'automation.manage': ['manager'],
  'time.log_own': ['developer', 'manager'],
  // Developers only while the project shares time. visibleTime() then limits it by date (phase 5).
  'time.read_shared': ['developer:if-time-shared', 'manager'],
  'time.read_all': ['manager'],
  'time.correct': ['manager'],
  'timesheet.decide': ['manager'],
  'sprint.manage': ['manager'],
  // A move a restricted workflow keeps for project managers. Never a comparison of role names.
  'issue.move_restricted': ['manager'],
  'report.view': ['manager'],
  'project.settings': ['manager'],
  'project.members': ['manager'],
  'project.archive': ['manager'],
} as const satisfies Record<string, readonly (ProjectRole | 'developer:if-time-shared')[]>;

export type WorkspacePermission = keyof typeof workspacePermissions;
export type ProjectPermission = keyof typeof projectPermissions;
export type Permission = WorkspacePermission | ProjectPermission;

/** What a permission check needs to know about a project. role is empty for non-members. */
export type ProjectAccess = { role: ProjectRole | null; timeSharedFrom: Date | null };

type Person = Pick<Ctx, 'workspaceRole'>;

export function can(ctx: Person, permission: WorkspacePermission): boolean;
export function can(ctx: Person, permission: ProjectPermission, project: ProjectAccess): boolean;
export function can(ctx: Person, permission: Permission, project?: ProjectAccess): boolean {
  if (Object.hasOwn(workspacePermissions, permission)) {
    const roles: readonly string[] = workspacePermissions[permission as WorkspacePermission];
    return roles.includes(ctx.workspaceRole);
  }
  if (!Object.hasOwn(projectPermissions, permission) || !project) return false;
  if (ctx.workspaceRole === 'admin') return true;
  if (!project.role) return false;
  const roles: readonly string[] = projectPermissions[permission as ProjectPermission];
  return (
    roles.includes(project.role) ||
    (project.timeSharedFrom !== null && roles.includes(`${project.role}:if-time-shared`))
  );
}

export function requirePermission(ctx: Person, permission: WorkspacePermission): void;
export function requirePermission(
  ctx: Person,
  permission: ProjectPermission,
  project: ProjectAccess,
): void;
export function requirePermission(ctx: Person, permission: Permission, project?: ProjectAccess) {
  if (!can(ctx, permission as ProjectPermission, project as ProjectAccess)) {
    throw forbidden(permission);
  }
}

const roleNames: Record<string, string> = {
  viewer: 'viewer',
  developer: 'developer',
  manager: 'project manager',
  member: 'workspace member',
  admin: 'workspace admin',
};

/** Who a permission is for, such as "developer or project manager", to say in an error. */
export function whoMay(permission: string) {
  const all: Record<string, readonly string[]> = { ...workspacePermissions, ...projectPermissions };
  const roles = (Object.hasOwn(all, permission) ? all[permission]! : []).filter(
    (role) => role in roleNames,
  );
  return roles.map((role) => roleNames[role]!).join(' or ');
}

export const workspacePermissionNames = Object.keys(workspacePermissions) as WorkspacePermission[];
export const projectPermissionNames = Object.keys(projectPermissions) as ProjectPermission[];

/** For the web app, so it can hide what a person can't use without knowing about roles. */
export const permissionsInWorkspace = (ctx: Person) =>
  workspacePermissionNames.filter((name) => can(ctx, name));
export const permissionsInProject = (ctx: Person, project: ProjectAccess) =>
  projectPermissionNames.filter((name) => can(ctx, name, project));
