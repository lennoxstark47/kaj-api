import { z } from 'zod';
import * as c from '../contract/index.js';
import * as auth from '../services/auth.js';
import * as people from '../services/people.js';
import * as projectMembers from '../services/project-members.js';
import * as projects from '../services/projects.js';
import { publicRoute, sessionRoute, workspaceRoute, type Route } from './route.js';

const keyParam = z.object({ key: z.string() });
const idParam = z.object({ id: z.uuid() });
const keyAndIdParams = z.object({ key: z.string(), id: z.uuid() });

const showMe = (s: {
  userId: string;
  email: string;
  name: string;
  theme: 'system' | 'light' | 'dark';
}) => ({
  id: s.userId,
  email: s.email,
  name: s.name,
  theme: s.theme,
});

/** Every route Kaj has. A new one also needs an entry in tests/route-cases.ts. */
export const routes: Route[] = [
  publicRoute(
    'get',
    '/health',
    'Used by monitoring. Says nothing about customers.',
    { summary: 'Check the server is up', response: z.object({ ok: z.literal(true) }) },
    () => Promise.resolve({ ok: true as const }),
  ),

  // Signing in
  publicRoute(
    'post',
    '/auth/login',
    'Nobody is signed in yet.',
    { summary: 'Sign in', body: c.signInBody },
    async ({ body, address, cookie }) => {
      cookie.set(await auth.signIn(body.email, body.password, address));
    },
  ),
  publicRoute(
    'post',
    '/auth/logout',
    'Works even when the session has already ended.',
    { summary: 'Sign out' },
    async ({ cookie }) => {
      if (cookie.token) await auth.signOut(cookie.token);
      cookie.clear();
    },
  ),
  publicRoute(
    'post',
    '/auth/password-reset/request',
    "The person can't sign in.",
    { summary: 'Email a link that sets a new password', body: c.resetRequestBody },
    async ({ body, address }) => {
      // Not awaited: waiting would show, by the time taken, whether the address has an account.
      await Promise.resolve();
      auth.requestPasswordReset(body.email, address).catch(() => undefined);
    },
  ),
  publicRoute(
    'post',
    '/auth/password-reset/check',
    'The link is the proof.',
    { summary: 'Check a reset link still works', body: c.tokenBody },
    ({ body, address }) => auth.checkResetLink(body.token, address),
  ),
  publicRoute(
    'post',
    '/auth/password-reset',
    'The link is the proof.',
    { summary: 'Set a new password from a reset link', body: c.resetPasswordBody },
    ({ body, address }) => auth.resetPassword(body.token, body.password, address),
  ),
  publicRoute(
    'post',
    '/invitations/preview',
    'The link is the proof.',
    { summary: 'See what an invitation is for', body: c.tokenBody, response: c.invitationPreview },
    ({ body, address }) => people.previewInvitation(body.token, address),
  ),
  publicRoute(
    'post',
    '/invitations/accept',
    'The link is the proof.',
    {
      summary: 'Join a workspace and sign in',
      body: c.acceptInvitationBody,
      response: c.accepted,
    },
    async ({ body, address, requestId, cookie }) => {
      const joined = await people.acceptInvitation(body, address, requestId);
      cookie.set(joined.session);
      return { workspace: joined.workspace };
    },
  ),

  // Yourself
  sessionRoute(
    'get',
    '/me',
    { summary: 'The signed-in person', response: c.me },
    (_call, session) => Promise.resolve(showMe(session)),
  ),
  sessionRoute(
    'patch',
    '/me',
    { summary: 'Change your name or theme', body: c.updateMeBody, response: c.me },
    ({ body }, session) => auth.updateMe(session, body),
  ),
  sessionRoute(
    'get',
    '/workspaces',
    { summary: 'Workspaces you belong to', response: z.array(c.workspaceSummary) },
    (_call, session) => auth.listMyWorkspaces(session),
  ),

  // Workspace and people
  workspaceRoute(
    'get',
    '/',
    'workspace.view',
    { summary: 'Read the workspace', response: c.workspace },
    (_call, ctx) => people.getWorkspace(ctx),
  ),
  workspaceRoute(
    'get',
    '/members',
    'people.view',
    { summary: 'List people', response: z.array(c.member) },
    (_call, ctx) => people.listMembers(ctx),
  ),
  workspaceRoute(
    'patch',
    '/members/:id',
    'people.manage',
    {
      summary: "Change a person's role, deactivate or reactivate them",
      params: idParam,
      body: c.updateMemberBody,
      response: c.member,
    },
    ({ params, body }, ctx) => people.updateMember(ctx, params.id, body),
  ),
  workspaceRoute(
    'get',
    '/invitations',
    'people.manage',
    { summary: 'List invitations not yet accepted', response: z.array(c.invitation) },
    (_call, ctx) => people.listInvitations(ctx),
  ),
  workspaceRoute(
    'post',
    '/invitations',
    'people.manage',
    {
      summary: 'Invite someone. Inviting the same address again replaces the link',
      body: c.inviteBody,
      response: c.newInvitation,
      status: 201,
    },
    ({ body }, ctx) => people.invite(ctx, body),
  ),
  workspaceRoute(
    'delete',
    '/invitations/:id',
    'people.manage',
    { summary: 'Withdraw an invitation', params: idParam },
    ({ params }, ctx) => people.withdrawInvitation(ctx, params.id),
  ),

  // Projects
  workspaceRoute(
    'get',
    '/projects',
    'workspace.view',
    {
      summary: 'List the projects you can open',
      query: c.listProjectsQuery,
      response: z.array(c.projectSummary),
    },
    ({ query }, ctx) => projects.listProjects(ctx, { archived: query.archived === 'true' }),
  ),
  workspaceRoute(
    'post',
    '/projects',
    'project.create',
    {
      summary: 'Create a project and become its manager',
      body: c.createProjectBody,
      response: c.project,
      status: 201,
    },
    ({ body }, ctx) => projects.createProject(ctx, body),
  ),
  workspaceRoute(
    'get',
    '/projects/:key',
    'project.view',
    { summary: 'Read a project', params: keyParam, response: c.project },
    ({ params }, ctx) => projects.getProject(ctx, params.key),
  ),
  workspaceRoute(
    'patch',
    '/projects/:key',
    'project.settings',
    {
      summary: 'Rename, archive or restore a project',
      params: keyParam,
      body: c.updateProjectBody,
      response: c.project,
    },
    ({ params, body }, ctx) => projects.updateProject(ctx, params.key, body),
  ),
  workspaceRoute(
    'get',
    '/projects/:key/members',
    'project.view',
    { summary: 'List project members', params: keyParam, response: z.array(c.projectMember) },
    ({ params }, ctx) => projectMembers.listProjectMembers(ctx, params.key),
  ),
  workspaceRoute(
    'put',
    '/projects/:key/members/:id',
    'project.members',
    {
      summary: 'Add someone to a project or change their role',
      params: keyAndIdParams,
      body: c.projectMemberBody,
      response: c.projectMember,
    },
    ({ params, body }, ctx) =>
      projectMembers.setProjectMember(ctx, params.key, params.id, body.role),
  ),
  workspaceRoute(
    'delete',
    '/projects/:key/members/:id',
    'project.members',
    { summary: 'Remove someone from a project', params: keyAndIdParams },
    ({ params }, ctx) => projectMembers.removeProjectMember(ctx, params.key, params.id),
  ),
];
