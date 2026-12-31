import { z } from 'zod';
import * as c from '../contract/index.js';
import * as ai from '../services/ai/settings.js';
import * as auth from '../services/auth.js';
import * as rules from '../services/automation/rules.js';
import * as ruleLog from '../services/automation/log.js';
import * as boardSettings from '../services/board-settings.js';
import * as changes from '../services/changes.js';
import { catchUpOnDiscussion } from '../services/catch-up/discussion.js';
import { catchUp } from '../services/catch-up/known.js';
import * as comments from '../services/comments.js';
import * as files from '../services/files/attachments.js';
import { partBytes } from '../services/files/shown.js';
import * as github from '../services/github/connect.js';
import * as linking from '../services/github/linking.js';
import * as issueViews from '../services/issue-views.js';
import * as issues from '../services/issues.js';
import * as mail from '../services/mail-settings.js';
import * as people from '../services/people.js';
import { mostBytes } from '../services/documents/reading.js';
import * as drafts from '../services/project-drafts/drafts.js';
import * as projectMembers from '../services/project-members.js';
import { exportProject } from '../services/project-moves/export.js';
import * as imports from '../services/project-moves/imports.js';
import * as projects from '../services/projects.js';
import * as reports from '../services/reports.js';
import * as search from '../services/search.js';
import * as sprints from '../services/sprints.js';
import * as suggestions from '../services/suggestions/suggest.js';
import * as ticketCheck from '../services/ticket-check/check.js';
import { writeForMe } from '../services/ticket-check/write.js';
import * as time from '../services/time.js';
import * as timesheets from '../services/timesheets.js';
import * as tokens from '../services/tokens.js';
import * as workflow from '../services/workflow.js';
import { publicRoute, sessionRoute, workspaceRoute, type Route } from './route.js';

const keyParam = z.object({ key: z.string() });
const partParams = z.object({ id: z.uuid(), part: z.coerce.number().int().min(1).max(200) });
const idParam = z.object({ id: z.uuid() });
const linkParams = z.object({ key: z.string(), id: z.uuid() });
const keyAndIdParams = z.object({ key: z.string(), id: z.uuid() });

const weekParams = z.object({ key: z.string(), week: c.monday });
const sheetParams = weekParams.extend({ user: z.uuid() });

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
    'patch',
    '/',
    'workspace.mcp',
    {
      summary: 'Let Claude connect to the workspace, or turn it off',
      body: c.updateWorkspaceBody,
      response: c.workspace,
    },
    ({ body }, ctx) => people.updateWorkspace(ctx, body),
  ),
  workspaceRoute(
    'get',
    '/tokens',
    'token.manage_own',
    { summary: 'List your access tokens', response: z.array(c.accessToken) },
    (_call, ctx) => tokens.listTokens(ctx),
  ),
  workspaceRoute(
    'post',
    '/tokens',
    'token.manage_own',
    {
      summary: 'Create an access token. The token is in this answer only',
      body: c.createTokenBody,
      response: c.newAccessToken,
      status: 201,
    },
    ({ body }, ctx) => tokens.createToken(ctx, body),
  ),
  workspaceRoute(
    'delete',
    '/tokens/:id',
    'token.manage_own',
    { summary: 'Revoke one of your access tokens', params: idParam },
    ({ params }, ctx) => tokens.revokeToken(ctx, params.id),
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
    'post',
    '/members/:id/match',
    'people.manage',
    {
      summary:
        'Say who a placeholder of an imported project is. All that was theirs becomes that person’s',
      params: idParam,
      body: c.matchPlaceholderBody,
    },
    ({ params, body }, ctx) => people.matchPlaceholder(ctx, params.id, body.person),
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

  // AI
  workspaceRoute(
    'get',
    '/ai/settings',
    'workspace.integrations',
    { summary: 'Whether AI is on, its models, and what it cost', response: c.aiSettings },
    (_call, ctx) => ai.getAiSettings(ctx),
  ),
  workspaceRoute(
    'patch',
    '/ai/settings',
    'workspace.integrations',
    {
      summary: 'Turn AI on or off, replace the key, change the models or the limit',
      body: c.updateAiSettingsBody,
      response: c.aiSettings,
    },
    ({ body }, ctx) => ai.updateAiSettings(ctx, body),
  ),

  // Email
  workspaceRoute(
    'get',
    '/mail/settings',
    'workspace.integrations',
    { summary: 'The mail services, in the order they are tried', response: c.mailSettings },
    (_call, ctx) => mail.getMailSettings(ctx),
  ),
  workspaceRoute(
    'patch',
    '/mail/settings',
    'workspace.integrations',
    {
      summary: 'Choose the mail service that goes first',
      body: c.updateMailSettingsBody,
      response: c.mailSettings,
    },
    ({ body }, ctx) => mail.updateMailSettings(ctx, body),
  ),

  // GitHub
  workspaceRoute(
    'get',
    '/github',
    'workspace.integrations',
    { summary: 'List GitHub accounts, their repositories and who uses them', response: c.github },
    (_call, ctx) => github.getGithub(ctx),
  ),
  workspaceRoute(
    'post',
    '/github/connect',
    'workspace.integrations',
    { summary: 'Start connecting: where to choose repositories', response: c.githubAddress },
    ({ cookie }, ctx) => github.startConnecting(ctx, cookie.token!),
  ),
  workspaceRoute(
    'post',
    '/github/sign-in',
    'workspace.integrations',
    {
      summary: 'After choosing repositories: where to sign in at GitHub',
      body: c.signInToGithubBody,
      response: c.githubAddress,
    },
    ({ body, cookie }, ctx) => github.startSigningIn(ctx, cookie.token!, body),
  ),
  workspaceRoute(
    'post',
    '/github/finish',
    'workspace.integrations',
    {
      summary: 'After an owner approved a request, or after stopping halfway: where to sign in',
      body: c.finishGithubBody,
      response: c.githubAddress,
    },
    ({ body, cookie }, ctx) => github.startFinishing(ctx, cookie.token!, body),
  ),
  workspaceRoute(
    'post',
    '/github/confirm',
    'workspace.integrations',
    {
      summary: 'After signing in at GitHub: finish connecting',
      body: c.confirmGithubBody,
      response: c.github,
    },
    ({ body, cookie }, ctx) => github.finishConnecting(ctx, cookie.token!, body),
  ),
  workspaceRoute(
    'delete',
    '/github/:id',
    'workspace.integrations',
    { summary: 'Disconnect a GitHub account, and uninstall Kaj there', params: idParam },
    ({ params }, ctx) => github.disconnect(ctx, params.id),
  ),
  workspaceRoute(
    'put',
    '/projects/:key/repositories',
    'workspace.integrations',
    {
      summary: 'Choose which repositories a project uses',
      params: keyParam,
      body: c.chooseRepositoriesBody,
    },
    ({ params, body }, ctx) => github.chooseRepositories(ctx, params.key, body),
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
  // Projects from another workspace. The file comes in parts, as with files on issues.
  workspaceRoute(
    'get',
    '/projects/:key/export',
    'project.export',
    {
      summary: 'Everything in a project as one file, to import it into another workspace',
      params: keyParam,
      query: c.exportProjectQuery,
      download: true,
    },
    ({ params, query }, ctx) => exportProject(ctx, params.key, query.without !== 'files'),
  ),
  workspaceRoute(
    'post',
    '/project-imports',
    'project.import',
    {
      summary: 'Begin to send a project file. It replaces the one you sent before',
      body: c.newProjectImportBody,
      response: c.projectImport,
      status: 201,
    },
    ({ body }, ctx) => imports.startImport(ctx, body.bytes),
  ),
  workspaceRoute(
    'put',
    '/project-imports/:id/parts/:part',
    'project.import',
    {
      summary: 'Send one part of a project file. The answer to the last part has the preview',
      params: partParams,
      body: c.attachmentPart,
      upload: partBytes,
      part: true,
      response: c.projectImport,
    },
    ({ params, body }, ctx) => imports.receiveImportPart(ctx, params.id, params.part, body.bytes),
  ),
  workspaceRoute(
    'get',
    '/project-imports/:id',
    'project.import',
    { summary: 'Read how an import is going', params: idParam, response: c.projectImport },
    ({ params }, ctx) => imports.getImport(ctx, params.id),
  ),
  workspaceRoute(
    'post',
    '/project-imports/:id/import',
    'project.import',
    {
      summary: 'Import the project, all of it or nothing. Read it again until it is done',
      params: idParam,
      body: c.importProjectBody,
      response: c.projectImport,
    },
    ({ params, body }, ctx) => imports.importProject(ctx, params.id, body),
  ),
  workspaceRoute(
    'delete',
    '/project-imports/:id',
    'project.import',
    { summary: 'Forget a project file', params: idParam },
    ({ params }, ctx) => imports.discardImport(ctx, params.id),
  ),
  // Projects from documents. Each draft is only for the person who made it.
  workspaceRoute(
    'post',
    '/project-drafts/files',
    'project.create',
    {
      summary: 'Read a document. Its text is kept in memory for an hour, and the file not at all',
      upload: mostBytes,
      body: c.documentUpload,
      response: c.readFile,
      status: 201,
    },
    ({ body }, ctx) => drafts.readUpload(ctx, body),
  ),
  workspaceRoute(
    'delete',
    '/project-drafts/files/:id',
    'project.create',
    { summary: 'Forget a document that was read', params: idParam },
    ({ params }, ctx) => drafts.forgetUpload(ctx, params.id),
  ),
  workspaceRoute(
    'get',
    '/project-drafts',
    'project.create',
    { summary: 'List your drafts of projects', response: z.array(c.projectDraftSummary) },
    (_call, ctx) => drafts.listDrafts(ctx),
  ),
  workspaceRoute(
    'post',
    '/project-drafts',
    'project.create',
    {
      summary: 'Draft a project from documents that were read. Read it again until it is ready',
      body: c.draftProjectBody,
      response: c.projectDraft,
      status: 201,
    },
    ({ body }, ctx) => drafts.startDraft(ctx, body),
  ),
  workspaceRoute(
    'get',
    '/project-drafts/:id',
    'project.create',
    { summary: 'Read one of your drafts', params: idParam, response: c.projectDraft },
    ({ params }, ctx) => drafts.getDraft(ctx, params.id),
  ),
  workspaceRoute(
    'put',
    '/project-drafts/:id/choices',
    'project.create',
    {
      summary: 'Keep what you ticked, answered and dismissed',
      params: idParam,
      body: c.draftChoices,
    },
    ({ params, body }, ctx) => drafts.saveChoices(ctx, params.id, body),
  ),
  workspaceRoute(
    'post',
    '/project-drafts/:id/create',
    'project.create',
    {
      summary: 'Create the project with what is ticked, all of it or nothing',
      params: idParam,
      body: c.createDraftedBody,
      response: c.createdProject,
      status: 201,
    },
    ({ params, body }, ctx) => drafts.createFromDraft(ctx, params.id, body),
  ),
  workspaceRoute(
    'delete',
    '/project-drafts/:id',
    'project.create',
    { summary: 'Discard one of your drafts', params: idParam },
    ({ params }, ctx) => drafts.discardDraft(ctx, params.id),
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
      summary: 'Rename, archive or restore a project, or change its time settings',
      params: keyParam,
      body: c.updateProjectBody,
      response: c.project,
    },
    ({ params, body }, ctx) => projects.updateProject(ctx, params.key, body),
  ),
  workspaceRoute(
    'get',
    '/projects/:key/board-settings',
    'project.settings',
    {
      summary: 'The statuses and columns of a project’s board, with the issues in each status',
      params: keyParam,
      response: c.boardSettings,
    },
    ({ params }, ctx) => boardSettings.getBoardSettings(ctx, params.key),
  ),
  workspaceRoute(
    'put',
    '/projects/:key/board-settings',
    'project.settings',
    {
      summary:
        'Save statuses and columns together. 409 if someone else saved while you were working',
      params: keyParam,
      body: c.saveBoardSettingsBody,
      response: c.boardSettings,
    },
    ({ params, body }, ctx) => boardSettings.saveBoardSettings(ctx, params.key, body),
  ),
  workspaceRoute(
    'get',
    '/projects/:key/workflow',
    'project.settings',
    {
      summary: 'Whether the workflow is open or restricted, and the moves it allows',
      params: keyParam,
      response: c.workflowSettings,
    },
    ({ params }, ctx) => workflow.getWorkflow(ctx, params.key),
  ),
  workspaceRoute(
    'put',
    '/projects/:key/workflow',
    'project.settings',
    {
      summary:
        'Replace the workflow and its moves. 409 if someone else saved while you were working',
      params: keyParam,
      body: c.saveWorkflowBody,
      response: c.workflowSettings,
    },
    ({ params, body }, ctx) => workflow.saveWorkflow(ctx, params.key, body),
  ),
  workspaceRoute(
    'get',
    '/projects/:key/rules',
    'automation.view',
    {
      summary:
        'The automation rules of a project in the order they run, and what they can refer to',
      params: keyParam,
      response: c.ruleList,
    },
    ({ params }, ctx) => rules.listRules(ctx, params.key),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/rules',
    'automation.manage',
    {
      summary: 'Create a rule. It acts for you, and can only do what you can',
      params: keyParam,
      body: c.createRuleBody,
      response: c.rule,
      status: 201,
    },
    ({ params, body }, ctx) => rules.createRule(ctx, params.key, body),
  ),
  workspaceRoute(
    'put',
    '/projects/:key/rules/order',
    'automation.manage',
    {
      summary: 'Change the order in which rules run. Send every rule',
      params: keyParam,
      body: c.ruleOrderBody,
      response: c.ruleList,
    },
    ({ params, body }, ctx) => rules.orderRules(ctx, params.key, body.rules),
  ),
  workspaceRoute(
    'patch',
    '/rules/:id',
    'automation.manage',
    {
      summary: 'Change a rule, or turn it on or off. It then acts for you',
      params: idParam,
      body: c.updateRuleBody,
      response: c.rule,
    },
    ({ params, body }, ctx) => rules.updateRule(ctx, params.id, body),
  ),
  workspaceRoute(
    'delete',
    '/rules/:id',
    'automation.manage',
    { summary: 'Remove a rule. History keeps its name', params: idParam },
    ({ params }, ctx) => rules.removeRule(ctx, params.id),
  ),
  workspaceRoute(
    'get',
    '/rules/:id/runs',
    'automation.view',
    {
      summary: 'What a rule did in the last 90 days, newest first',
      params: idParam,
      query: c.ruleRunsQuery,
      response: c.ruleRuns,
    },
    ({ params, query }, ctx) => ruleLog.listRuns(ctx, params.id, query),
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

  workspaceRoute(
    'get',
    '/claude-changes',
    'workspace.view',
    {
      summary: 'What Claude changed for you, newest first',
      query: c.claudeChangesQuery,
      response: c.claudeChanges,
    },
    async ({ query }, ctx) => (await changes.getClaudeChanges(ctx, query.limit)).changes,
  ),
  workspaceRoute(
    'get',
    '/projects/:key/activity',
    'project.view',
    {
      summary: 'What changed in a project, newest first',
      params: keyParam,
      query: c.projectActivityQuery,
      response: c.projectActivity,
    },
    ({ params, query }, ctx) => changes.getProjectActivity(ctx, params.key, query),
  ),

  // Sprints
  workspaceRoute(
    'get',
    '/projects/:key/backlog',
    'project.view',
    {
      summary: 'Active and planned sprints with their issues, and open issues in no sprint',
      params: keyParam,
      response: c.backlog,
    },
    ({ params }, ctx) => sprints.getBacklog(ctx, params.key),
  ),
  // Both read, but with "post", because servers write addresses in their logs and titles don't belong there.
  workspaceRoute(
    'post',
    '/projects/:key/suggestions',
    'suggestion.view',
    {
      summary: 'Who could take an issue and why, and issues like it',
      params: keyParam,
      body: c.suggestionsBody,
      response: c.suggestions,
    },
    ({ params, body }, ctx) => suggestions.suggest(ctx, params.key, body),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/suggestions/backlog',
    'suggestion.view',
    {
      summary: 'Who could take each issue in a sprint or the backlog that nobody has',
      params: keyParam,
      body: c.backlogSuggestionsBody,
      response: c.backlogSuggestions,
    },
    ({ params, body }, ctx) => suggestions.suggestForList(ctx, params.key, body),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/ticket-check',
    'issue.write',
    {
      summary: 'What could be clearer in an issue before it is created',
      params: keyParam,
      body: c.ticketCheckBody,
      response: c.ticketCheck,
    },
    ({ params, body }, ctx) => ticketCheck.check(ctx, params.key, body),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/ticket-check/translated',
    'ai.use',
    {
      summary: 'The same for an issue in another language. AI translates it for the check',
      params: keyParam,
      body: c.ticketCheckBody,
      response: c.ticketCheck,
    },
    ({ params, body }, ctx) => ticketCheck.checkTranslated(ctx, params.key, body),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/ticket-check/write',
    'ai.use',
    {
      summary: 'Draft a “done when” line, or split a paragraph, with AI',
      params: keyParam,
      body: c.writeForMeBody,
      response: c.writtenForMe,
    },
    ({ params, body }, ctx) => writeForMe(ctx, params.key, body),
  ),
  workspaceRoute(
    'get',
    '/projects/:key/sprints',
    'project.view',
    {
      summary: 'List sprints: the active one, then planned, then completed',
      params: keyParam,
      response: z.array(c.sprint),
    },
    ({ params }, ctx) => sprints.listSprints(ctx, params.key),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/sprints',
    'sprint.manage',
    {
      summary: 'Plan a sprint',
      params: keyParam,
      body: c.createSprintBody,
      response: c.sprint,
      status: 201,
    },
    ({ params, body }, ctx) => sprints.createSprint(ctx, params.key, body),
  ),
  workspaceRoute(
    'patch',
    '/sprints/:id',
    'sprint.manage',
    {
      summary: 'Change the name, goal or dates of a sprint that is not completed',
      params: idParam,
      body: c.updateSprintBody,
      response: c.sprint,
    },
    ({ params, body }, ctx) => sprints.updateSprint(ctx, params.id, body),
  ),
  workspaceRoute(
    'post',
    '/sprints/:id/start',
    'sprint.manage',
    {
      summary: 'Start a planned sprint. 409 if another is active',
      params: idParam,
      body: c.startSprintBody,
      response: c.sprint,
    },
    ({ params, body }, ctx) => sprints.startSprint(ctx, params.id, body),
  ),
  workspaceRoute(
    'post',
    '/sprints/:id/complete',
    'sprint.manage',
    {
      summary: 'Complete the active sprint, and move its unfinished issues',
      params: idParam,
      body: c.completeSprintBody,
      response: c.completedSprint,
    },
    ({ params, body }, ctx) => sprints.completeSprint(ctx, params.id, body),
  ),

  // Issues
  workspaceRoute(
    'get',
    '/issues',
    'workspace.view',
    {
      summary: 'Search and filter, in one project or every project you can open',
      query: c.issuesQuery,
      response: c.issueList,
    },
    ({ query: { category, ...query } }, ctx) =>
      search.searchIssues(ctx, { ...query, statusCategory: category, countPeople: true }),
  ),
  workspaceRoute(
    'get',
    '/projects/:key/board',
    'project.view',
    {
      summary:
        'The active sprint by status, or open issues with those finished in the last 14 days',
      params: keyParam,
      query: c.boardQuery,
      response: c.board,
    },
    ({ params, query }, ctx) => issueViews.getBoard(ctx, params.key, query.types),
  ),
  workspaceRoute(
    'post',
    '/issues',
    'issue.write',
    { summary: 'Create an issue', body: c.createIssueBody, response: c.issue, status: 201 },
    ({ body }, ctx) => issues.createIssue(ctx, body),
  ),
  workspaceRoute(
    'get',
    '/issues/:key',
    'project.view',
    { summary: 'Read an issue', params: keyParam, response: c.issue },
    ({ params }, ctx) => issueViews.getIssue(ctx, params.key),
  ),
  workspaceRoute(
    'patch',
    '/issues/:key',
    'issue.write',
    {
      summary: 'Change an issue. 409 with the current issue if the version is old',
      params: keyParam,
      body: c.updateIssueBody,
      response: c.issue,
    },
    ({ params, body }, ctx) => issues.updateIssue(ctx, params.key, body),
  ),
  workspaceRoute(
    'post',
    '/issues/:key/move',
    'issue.write',
    {
      summary: 'Change status, sprint and order in one step',
      params: keyParam,
      body: c.moveIssueBody,
      response: c.issue,
    },
    ({ params, body }, ctx) => issues.moveIssue(ctx, params.key, body),
  ),
  workspaceRoute(
    'post',
    '/issues/:key/archive',
    'issue.write',
    { summary: 'Archive an issue and its subtasks', params: keyParam, response: c.issue },
    ({ params }, ctx) => issues.archiveIssue(ctx, params.key),
  ),
  workspaceRoute(
    'post',
    '/issues/:key/restore',
    'issue.write',
    {
      summary: 'Restore an issue and the subtasks archived with it',
      params: keyParam,
      response: c.issue,
    },
    ({ params }, ctx) => issues.restoreIssue(ctx, params.key),
  ),
  workspaceRoute(
    'get',
    '/issues/:key/activity',
    'project.view',
    {
      summary: 'Comments and history, newest first',
      params: keyParam,
      query: c.issueActivityQuery,
      response: c.issueActivity,
    },
    ({ params, query }, ctx) => issueViews.getIssueActivity(ctx, params.key, query),
  ),
  workspaceRoute(
    'post',
    '/issues/:key/catch-up',
    'project.view',
    {
      summary: 'Where an issue stands: what it waits for, and what changed last',
      params: keyParam,
      response: c.catchUp,
    },
    ({ params }, ctx) => catchUp(ctx, params.key),
  ),
  workspaceRoute(
    'post',
    '/issues/:key/catch-up/discussion',
    'ai.use',
    {
      summary: 'What a long discussion decided and left open, read by AI',
      params: keyParam,
      response: c.catchUpDiscussion,
    },
    ({ params }, ctx) => catchUpOnDiscussion(ctx, params.key),
  ),
  // Files on issues. They come in parts, because servers on the way refuse large requests.
  workspaceRoute(
    'post',
    '/projects/:key/attachments',
    'issue.write',
    {
      summary: 'Begin to attach a file, to an issue or to one that is still being written',
      params: keyParam,
      body: c.newAttachmentBody,
      response: c.startedAttachment,
      status: 201,
    },
    ({ params, body }, ctx) => files.startAttachment(ctx, params.key, body),
  ),
  workspaceRoute(
    'put',
    '/attachments/:id/parts/:part',
    'issue.write',
    {
      summary: 'Send one part of a file. The answer to the last part is the file',
      params: partParams,
      body: c.attachmentPart,
      upload: partBytes,
      part: true,
      response: c.receivedPart,
    },
    ({ params, body }, ctx) => files.receivePart(ctx, params.id, params.part, body.bytes),
  ),
  workspaceRoute(
    'get',
    '/attachments/:id/file',
    'project.view',
    {
      summary:
        'The attached file itself, or a redirect to where it can be opened for a few minutes. Pictures can be shown, everything else is only saved',
      params: idParam,
      query: c.attachmentQuery,
      attachment: true,
    },
    ({ params, query }, ctx) => files.readAttachment(ctx, params.id, query.download !== undefined),
  ),
  workspaceRoute(
    'delete',
    '/attachments/:id',
    'issue.write',
    { summary: 'Delete a file from an issue', params: idParam },
    ({ params }, ctx) => files.removeAttachment(ctx, params.id),
  ),
  workspaceRoute(
    'post',
    '/issues/:key/comments',
    'comment.create',
    {
      summary: 'Comment on an issue',
      params: keyParam,
      body: c.commentBody,
      response: c.comment,
      status: 201,
    },
    ({ params, body }, ctx) => comments.addComment(ctx, params.key, body.body),
  ),
  workspaceRoute(
    'patch',
    '/comments/:id',
    'comment.create',
    {
      summary: 'Edit your own comment',
      params: idParam,
      body: c.commentBody,
      response: c.comment,
    },
    ({ params, body }, ctx) => comments.editComment(ctx, params.id, body.body),
  ),
  workspaceRoute(
    'delete',
    '/comments/:id',
    'comment.create',
    { summary: 'Delete your own comment', params: idParam },
    ({ params }, ctx) => comments.deleteComment(ctx, params.id),
  ),

  // Pull requests
  workspaceRoute(
    'post',
    '/issues/:key/pull-requests',
    'issue.write',
    {
      summary: 'Link a pull request to an issue by its address on GitHub',
      params: keyParam,
      body: c.linkPullRequestBody,
      response: c.issue,
      status: 201,
    },
    ({ params, body }, ctx) => linking.linkPullRequest(ctx, params.key, body.url),
  ),
  workspaceRoute(
    'delete',
    '/issues/:key/pull-requests/:id',
    'issue.write',
    { summary: 'Unlink a pull request. Its key does not bring it back', params: linkParams },
    ({ params }, ctx) => linking.unlinkPullRequest(ctx, params.key, params.id),
  ),

  // Time
  workspaceRoute(
    'get',
    '/projects/:key/time',
    'time.log_own',
    {
      summary: 'Time in a week, limited to what you may see',
      params: keyParam,
      query: c.weekQuery,
      response: c.timeWeek,
    },
    ({ params, query }, ctx) => time.getWeek(ctx, params.key, query),
  ),
  workspaceRoute(
    'get',
    '/projects/:key/time.csv',
    'time.read_all',
    {
      summary: 'Export time with the approval status of each week',
      params: keyParam,
      query: c.timeExportQuery,
      file: true,
    },
    ({ params, query }, ctx) => time.exportTime(ctx, params.key, query),
  ),
  workspaceRoute(
    'post',
    '/issues/:key/time',
    'time.log_own',
    {
      summary: 'Log your own time on an issue',
      params: keyParam,
      body: c.logTimeBody,
      response: c.loggedTime,
      status: 201,
    },
    ({ params, body }, ctx) => time.logTime(ctx, params.key, body),
  ),
  workspaceRoute(
    'patch',
    '/time/:id',
    'time.log_own',
    {
      summary: "Change your own time, or correct someone's as a project manager",
      params: idParam,
      body: c.updateTimeBody,
      response: c.loggedTime,
    },
    ({ params, body }, ctx) => time.updateTime(ctx, params.id, body),
  ),
  workspaceRoute(
    'delete',
    '/time/:id',
    'time.log_own',
    { summary: 'Remove a time entry. History keeps it', params: idParam },
    ({ params }, ctx) => time.removeTime(ctx, params.id),
  ),

  // Timesheets
  workspaceRoute(
    'post',
    '/projects/:key/timesheets/:week/submit',
    'time.log_own',
    { summary: 'Submit your own week for approval', params: weekParams },
    ({ params }, ctx) => timesheets.submitWeek(ctx, params.key, params.week),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/timesheets/:week/withdraw',
    'time.log_own',
    { summary: 'Take back your own week before it is approved', params: weekParams },
    ({ params }, ctx) => timesheets.withdrawWeek(ctx, params.key, params.week),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/timesheets/:week/:user/approve',
    'timesheet.decide',
    { summary: "Approve someone else's submitted week", params: sheetParams },
    ({ params }, ctx) =>
      timesheets.decideWeek(ctx, params.key, { week: params.week, userId: params.user }, 'approve'),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/timesheets/:week/:user/return',
    'timesheet.decide',
    {
      summary: 'Send a submitted week back with a reason',
      params: sheetParams,
      body: c.timesheetReasonBody,
    },
    ({ params, body }, ctx) =>
      timesheets.decideWeek(
        ctx,
        params.key,
        { week: params.week, userId: params.user },
        'return',
        body.reason,
      ),
  ),
  workspaceRoute(
    'post',
    '/projects/:key/timesheets/:week/:user/reopen',
    'timesheet.decide',
    {
      summary: 'Open an approved week again with a reason',
      params: sheetParams,
      body: c.timesheetReasonBody,
    },
    ({ params, body }, ctx) =>
      timesheets.decideWeek(
        ctx,
        params.key,
        { week: params.week, userId: params.user },
        'reopen',
        body.reason,
      ),
  ),

  // Reports
  workspaceRoute(
    'get',
    '/projects/:key/reports/:sprint',
    'report.view',
    {
      summary: 'Progress, burndown, status, time, velocity and workload of a sprint',
      params: keyParam.extend({ sprint: c.sprintChoice }),
      query: c.reportQuery,
      response: c.report,
    },
    ({ params, query }, ctx) =>
      reports.getReport(ctx, params.key, { sprint: params.sprint, ...query }),
  ),
  workspaceRoute(
    'get',
    '/projects/:key/report.csv',
    'report.view',
    {
      summary: "Export a sprint's issues with points and time",
      params: keyParam,
      query: c.reportExportQuery,
      file: true,
    },
    ({ params, query }, ctx) => reports.exportReport(ctx, params.key, query),
  ),
];
