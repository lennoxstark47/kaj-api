import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { invite } from '../src/services/people.js';
import {
  beginConnecting,
  connectGithub,
  sharedGithub,
  stateIn,
  useRepository,
} from './helpers/github.js';
import {
  asOwner,
  createPerson,
  addToWorkspace,
  newAccessToken,
  type Person,
  type World,
} from './helpers/world.js';

type Request = {
  path: string;
  body?: object;
  file?: { name: string; text: string };
  /** One part of an attached file. */
  part?: string;
};

/**
 * One case for every route in a workspace. The expected answers come from "People and roles" in the
 * requirements, not from the code. A route missing here fails tests/routes.test.ts.
 *
 * member: in the workspace but not in the project, so the project must look as if it isn't there.
 * admin: a workspace admin who isn't in the project, so they show that full access works.
 */
export type RouteCase = {
  request: (world: World) => Request | Promise<Request>;
  expect: Record<'admin' | 'member' | 'viewer' | 'developer' | 'manager', number>;
};

const everyone = (status: number) => ({
  admin: status,
  member: status,
  viewer: status,
  developer: status,
  manager: status,
});
const adminsOnly = (status: number) => ({ ...everyone(403), admin: status });
const projectMembers = (status: number) => ({ ...everyone(status), member: 404 });
/** Developers and project managers, as "Create, change and archive issues" says. */
const issueWriters = (status: number) => ({ ...projectMembers(status), viewer: 403 });
const projectManagers = (status: number) => ({
  admin: status,
  member: 404,
  viewer: 403,
  developer: 403,
  manager: status,
});

/** Someone new in the workspace, so that changing them breaks no other case. */
async function newMember(world: World): Promise<Person> {
  const person = await createPerson('Extra Person');
  await addToWorkspace(world.workspaceId, person, 'member');
  return person;
}

/** A project file of two bytes that hasn't come yet. */
async function newImport(world: World) {
  const path = `${world.base}/project-imports`;
  const { body } = await world.admin.post(path, { bytes: 2 }).expect(201);
  return `${path}/${(body as { id: string }).id}`;
}
/** Someone of an imported project who isn't here. */
export async function newPlaceholder(world: World, name = 'Priya Sen') {
  const id = randomUUID();
  await asOwner(
    `insert into users (id, email, name, password_hash, placeholder)
     values ($1::uuid, $1::text || '@placeholder.invalid', $2, '!', true)`,
    [id, name],
  );
  await asOwner(
    `insert into memberships (workspace_id, user_id, role, deactivated_at, placeholder_email)
     values ($1, $2, 'member', now(), 'priya@example.com')`,
    [world.workspaceId, id],
  );
  return id;
}

async function newIssue(world: World, fields: object = {}) {
  const { body } = await world.developer
    .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'A task', ...fields })
    .expect(201);
  return body as { key: string; version: number; status: { id: string } };
}
/** An issue, and a pull request that doesn't name it. */
async function newPull(world: World) {
  const github = await sharedGithub();
  const { repository } = await useRepository(github, world);
  const { key } = await newIssue(world);
  return { key, url: github.addressOf(repository, github.open(repository)) };
}
async function newComment(world: World) {
  const { key } = await newIssue(world);
  const { body } = await world.developer
    .post(`${world.base}/issues/${key}/comments`, { body: 'From the developer' })
    .expect(201);
  return `${world.base}/comments/${(body as { id: string }).id}`;
}

/** A file that the developer began to attach, and sent if "whole". */
async function newAttachment(world: World, whole: boolean) {
  const { key } = await newIssue(world);
  const { body } = await world.developer
    .post(`${world.base}/projects/MED/attachments`, { name: 'notes.txt', bytes: 5, issue: key })
    .expect(201);
  const path = `${world.base}/attachments/${(body as { id: string }).id}`;
  if (whole) await world.developer.sendPart(`${path}/parts/1`, 'Hello').expect(200);
  return path;
}

/** Time the developer logged. */
export async function newEntry(world: World) {
  const { key } = await newIssue(world);
  const { body } = await world.developer
    .post(`${world.base}/issues/${key}/time`, { minutes: 90 })
    .expect(201);
  return `${world.base}/time/${(body as { entry: { id: string } }).entry.id}`;
}

let weeks = 0;
/** A week in the past that no other case uses, submitted by the developer unless told otherwise. */
export async function newSheet(
  world: World,
  state: 'open' | 'submitted' | 'approved' = 'submitted',
) {
  const monday = new Date(Date.UTC(2020, 0, 6 + 7 * (weeks += 1))).toISOString().slice(0, 10);
  const path = `${world.base}/projects/MED/timesheets/${monday}`;
  await world.manager.patch(`${world.base}/projects/MED`, { timesheetApproval: true }).expect(200);
  if (state !== 'open') await world.developer.post(`${path}/submit`).expect(204);
  if (state === 'approved') {
    await world.manager.post(`${path}/${world.developer.id}/approve`).expect(204);
  }
  return { monday, path, theirs: `${path}/${world.developer.id}` };
}

let planned = 0;
/** A sprint made for this case. Only one can be active, so an earlier one is completed first. */
export async function newSprint(world: World, start = false) {
  const { base, manager } = world;
  const { body: all } = await manager.get(`${base}/projects/MED/sprints`).expect(200);
  for (const { id } of (all as { id: string; state: string }[]).filter(
    (s) => s.state === 'active',
  )) {
    await manager
      .post(`${base}/sprints/${id}/complete`, { moveUnfinishedTo: 'backlog' })
      .expect(200);
  }
  const { body } = await manager
    .post(`${base}/projects/MED/sprints`, {
      name: `Sprint ${(planned += 1)}`,
      endsOn: '2099-01-01',
    })
    .expect(201);
  const path = `${base}/sprints/${(body as { id: string }).id}`;
  if (start) await manager.post(`${path}/start`).expect(200);
  return path;
}

const tasks = {
  name: 'Tasks.md',
  text: '# Booking\n- Add a visit\n- Move a visit\n- Cancel a visit',
};
/** A document that the developer chose. */
export async function newFile(world: World, file = tasks) {
  const path = `${world.base}/project-drafts/files`;
  const { body } = await world.developer.upload(path, file.name, file.text).expect(201);
  return (body as { id: string }).id;
}
let drafted = 0;
export async function draftBody(world: World, fields: object = {}) {
  return {
    name: 'Clinic booking',
    key: `CLN${(drafted += 1)}`,
    files: [await newFile(world)],
    sprintWeeks: 2,
    startsOn: '2027-01-04',
    sprintPoints: 24,
    ...fields,
  };
}
/** A draft that the developer made, once it is ready. No AI is asked for a list of tasks. */
export async function newDraft(world: World, fields: object = {}) {
  const path = `${world.base}/project-drafts`;
  const { body } = await world.developer.post(path, await draftBody(world, fields)).expect(201);
  const draft = `${path}/${(body as { id: string }).id}`;
  await vi.waitFor(async () => {
    const { body } = await world.developer.get(draft).expect(200);
    expect((body as { state: string }).state).toBe('ready');
  });
  return draft;
}

/** A rule the project manager made, turned off. */
export async function newRule(world: World, fields: object = {}) {
  const { body } = await world.manager
    .post(`${world.base}/projects/MED/rules`, {
      name: 'Comments raise priority',
      trigger: { kind: 'comment' },
      actions: [{ kind: 'priority', priority: 'high' }],
      ...fields,
    })
    .expect(201);
  return body as { id: string; version: number };
}

export const publicRoutes = [
  'GET /api/v1/health',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/logout',
  'POST /api/v1/auth/password-reset/request',
  'POST /api/v1/auth/password-reset/check',
  'POST /api/v1/auth/password-reset',
  'POST /api/v1/invitations/preview',
  'POST /api/v1/invitations/accept',
];

export const sessionRoutes = ['GET /api/v1/me', 'PATCH /api/v1/me', 'GET /api/v1/workspaces'];

export const workspaceRoutes: Record<string, RouteCase> = {
  'GET /': { request: (w) => ({ path: `${w.base}/` }), expect: everyone(200) },
  'PATCH /': {
    request: (w) => ({ path: `${w.base}/`, body: { mcpEnabled: false } }),
    expect: adminsOnly(200),
  },
  'GET /tokens': { request: (w) => ({ path: `${w.base}/tokens` }), expect: everyone(200) },
  'POST /tokens': {
    request: (w) => ({
      path: `${w.base}/tokens`,
      body: { name: 'Laptop', canChange: true },
    }),
    expect: everyone(201),
  },
  // The developer made it. Nobody else can know it exists, not even an admin.
  'DELETE /tokens/:id': {
    request: async (w) => ({
      path: `${w.base}/tokens/${(await newAccessToken(w.developer, w)).id}`,
    }),
    expect: { ...everyone(404), developer: 204 },
  },
  'GET /mail/settings': {
    request: (w) => ({ path: `${w.base}/mail/settings` }),
    expect: adminsOnly(200),
  },
  'PATCH /mail/settings': {
    request: (w) => ({ path: `${w.base}/mail/settings`, body: { first: 'folder' } }),
    expect: adminsOnly(200),
  },
  'GET /ai/settings': {
    request: (w) => ({ path: `${w.base}/ai/settings` }),
    expect: adminsOnly(200),
  },
  'PATCH /ai/settings': {
    request: (w) => ({ path: `${w.base}/ai/settings`, body: { monthlyLimitCents: 300 } }),
    expect: adminsOnly(200),
  },
  // Everyone in a workspace may create projects, so everyone may draft one. A draft is only for the
  // person who made it: for admins too, those of others don't exist.
  'GET /projects/:key/export': {
    request: (w) => ({ path: `${w.base}/projects/MED/export` }),
    expect: { ...projectMembers(403), admin: 200 },
  },
  'POST /project-imports': {
    request: (w) => ({ path: `${w.base}/project-imports`, body: { bytes: 100 } }),
    expect: adminsOnly(201),
  },
  'PUT /project-imports/:id/parts/:part': {
    request: async (w) => ({ path: `${await newImport(w)}/parts/1`, part: 'no' }),
    expect: adminsOnly(200),
  },
  'GET /project-imports/:id': {
    request: async (w) => ({ path: await newImport(w) }),
    expect: adminsOnly(200),
  },
  // Nothing was sent yet.
  'POST /project-imports/:id/import': {
    request: async (w) => ({
      path: `${await newImport(w)}/import`,
      body: { name: 'Clinic', key: 'CLI' },
    }),
    expect: adminsOnly(409),
  },
  'DELETE /project-imports/:id': {
    request: async (w) => ({ path: await newImport(w) }),
    expect: adminsOnly(204),
  },
  'POST /members/:id/match': {
    request: async (w) => ({
      path: `${w.base}/members/${await newPlaceholder(w)}/match`,
      body: { person: w.member.id },
    }),
    expect: adminsOnly(204),
  },
  'POST /project-drafts/files': {
    request: (w) => ({ path: `${w.base}/project-drafts/files`, file: tasks }),
    expect: everyone(201),
  },
  'DELETE /project-drafts/files/:id': {
    request: async (w) => ({ path: `${w.base}/project-drafts/files/${await newFile(w)}` }),
    expect: { ...everyone(404), developer: 204 },
  },
  'GET /project-drafts': {
    request: (w) => ({ path: `${w.base}/project-drafts` }),
    expect: everyone(200),
  },
  // The files belong to someone else, or the last draft is still being written.
  'POST /project-drafts': {
    request: async (w) => ({ path: `${w.base}/project-drafts`, body: await draftBody(w) }),
    expect: { ...everyone(409), developer: 201 },
  },
  'GET /project-drafts/:id': {
    request: async (w) => ({ path: await newDraft(w) }),
    expect: { ...everyone(404), developer: 200 },
  },
  'PUT /project-drafts/:id/choices': {
    request: async (w) => ({ path: `${await newDraft(w)}/choices`, body: { unticked: ['t1'] } }),
    expect: { ...everyone(404), developer: 204 },
  },
  'POST /project-drafts/:id/create': {
    request: async (w) => ({ path: `${await newDraft(w)}/create` }),
    expect: { ...everyone(404), developer: 201 },
  },
  'DELETE /project-drafts/:id': {
    request: async (w) => ({ path: await newDraft(w) }),
    expect: { ...everyone(404), developer: 204 },
  },
  'GET /github': { request: (w) => ({ path: `${w.base}/github` }), expect: adminsOnly(200) },
  'POST /github/connect': {
    request: (w) => ({ path: `${w.base}/github/connect` }),
    expect: adminsOnly(200),
  },
  'POST /github/sign-in': {
    request: async (w) => {
      const { body } = await w.admin.post(`${w.base}/github/connect`).expect(200);
      const state = stateIn((body as { url: string }).url);
      return { path: `${w.base}/github/sign-in`, body: { state, installationId: 1 } };
    },
    expect: adminsOnly(200),
  },
  'POST /github/finish': {
    request: (w) => ({ path: `${w.base}/github/finish`, body: {} }),
    expect: adminsOnly(200),
  },
  'POST /github/confirm': {
    request: async (w) => {
      const github = await sharedGithub();
      const address = await beginConnecting(w, await github.install(7));
      return { path: `${w.base}/github/confirm`, body: github.signIn(address, 7) };
    },
    expect: adminsOnly(200),
  },
  'DELETE /github/:id': {
    request: async (w) => {
      const { github, installation } = await connectGithub(await sharedGithub(), w, {
        login: `account-${randomUUID()}`,
      });
      const [row] = await asOwner<{ id: string }>(
        'select id from github_installations where installation_id = $1',
        [installation],
      );
      expect(github.accounts.map((account) => account.id)).toContain(row!.id);
      return { path: `${w.base}/github/${row!.id}` };
    },
    expect: adminsOnly(204),
  },
  'PUT /projects/:key/repositories': {
    request: async (w) => {
      const { github } = await connectGithub(await sharedGithub(), w);
      return {
        path: `${w.base}/projects/MED/repositories`,
        body: { repositories: [github.repositories[0]!.id] },
      };
    },
    expect: adminsOnly(204),
  },
  'GET /members': { request: (w) => ({ path: `${w.base}/members` }), expect: everyone(200) },
  'PATCH /members/:id': {
    request: async (w) => ({
      path: `${w.base}/members/${(await newMember(w)).id}`,
      body: { role: 'admin' },
    }),
    expect: adminsOnly(200),
  },
  'GET /invitations': {
    request: (w) => ({ path: `${w.base}/invitations` }),
    expect: adminsOnly(200),
  },
  'POST /invitations': {
    request: (w) => ({
      path: `${w.base}/invitations`,
      body: { email: `${randomUUID()}@example.com`, role: 'member' },
    }),
    expect: adminsOnly(201),
  },
  'DELETE /invitations/:id': {
    request: async (w) => {
      const invitation = await invite(
        {
          workspaceId: w.workspaceId,
          workspaceSlug: w.slug,
          userId: w.admin.id,
          workspaceRole: 'admin',
          accessTokenId: null,
          requestId: randomUUID(),
        },
        { email: `${randomUUID()}@example.com`, role: 'member' },
      );
      return { path: `${w.base}/invitations/${invitation.id}` };
    },
    expect: adminsOnly(204),
  },
  'GET /projects': { request: (w) => ({ path: `${w.base}/projects` }), expect: everyone(200) },
  'POST /projects': {
    request: (w) => ({
      path: `${w.base}/projects`,
      body: { name: 'New', key: `N${randomUUID().replaceAll('-', '').slice(0, 9)}` },
    }),
    expect: everyone(201),
  },
  'GET /projects/:key': {
    request: (w) => ({ path: `${w.base}/projects/MED` }),
    expect: projectMembers(200),
  },
  'PATCH /projects/:key': {
    request: (w) => ({ path: `${w.base}/projects/MED`, body: { name: 'Medicine delivery' } }),
    expect: projectManagers(200),
  },
  'GET /projects/:key/board-settings': {
    request: (w) => ({ path: `${w.base}/projects/MED/board-settings` }),
    expect: projectManagers(200),
  },
  'PUT /projects/:key/board-settings': {
    // Sends the board back unchanged, so the only thing under test is who may save it.
    request: async (w) => {
      const { body } = await w.manager.get(`${w.base}/projects/MED/board-settings`).expect(200);
      const statuses = body.statuses as {
        id: string;
        name: string;
        category: string;
        columnId: string | null;
      }[];
      const columns = body.columns as {
        id: string;
        name: string;
        minCards: number | null;
        maxCards: number | null;
      }[];
      return {
        path: `${w.base}/projects/MED/board-settings`,
        body: {
          settingsVersion: body.settingsVersion as number,
          statuses: statuses.map(({ id, name, category }) => ({ id, name, category })),
          columns: columns.map((column) => ({
            ...column,
            statuses: statuses.flatMap((status, place) =>
              status.columnId === column.id ? [place] : [],
            ),
          })),
        },
      };
    },
    expect: projectManagers(200),
  },
  'GET /projects/:key/workflow': {
    request: (w) => ({ path: `${w.base}/projects/MED/workflow` }),
    expect: projectManagers(200),
  },
  'PUT /projects/:key/workflow': {
    // Adds a status with a move to it, so a refusal also proves that no status was written.
    request: async (w) => {
      const { body } = await w.manager.get(`${w.base}/projects/MED/workflow`).expect(200);
      const added = randomUUID();
      return {
        path: `${w.base}/projects/MED/workflow`,
        body: {
          settingsVersion: body.settingsVersion as number,
          workflow: 'open',
          moves: [{ name: 'Set aside', fromStatusId: null, toStatusId: added }],
          statuses: [
            ...(body.statuses as { id: string; name: string; category: string }[]).map(
              ({ id, name, category }, place) => ({ id, name, category, x: place * 240, y: 0 }),
            ),
            { id: added, isNew: true, name: `Parked ${added}`.slice(0, 40), category: 'todo' },
          ],
        },
      };
    },
    expect: projectManagers(200),
  },
  'GET /projects/:key/rules': {
    request: (w) => ({ path: `${w.base}/projects/MED/rules` }),
    expect: issueWriters(200),
  },
  'POST /projects/:key/rules': {
    request: (w) => ({
      path: `${w.base}/projects/MED/rules`,
      body: {
        name: 'New issues go in the sprint',
        trigger: { kind: 'created' },
        actions: [{ kind: 'sprint', to: 'active' }],
      },
    }),
    expect: projectManagers(201),
  },
  'PUT /projects/:key/rules/order': {
    request: async (w) => {
      await newRule(w);
      await newRule(w);
      const { body } = await w.manager.get(`${w.base}/projects/MED/rules`).expect(200);
      const ids = (body as { rules: { id: string }[] }).rules.map((rule) => rule.id);
      return { path: `${w.base}/projects/MED/rules/order`, body: { rules: ids.reverse() } };
    },
    expect: projectManagers(200),
  },
  'PATCH /rules/:id': {
    request: async (w) => {
      const { id, version } = await newRule(w);
      return { path: `${w.base}/rules/${id}`, body: { version, enabled: true } };
    },
    expect: projectManagers(200),
  },
  'DELETE /rules/:id': {
    request: async (w) => ({ path: `${w.base}/rules/${(await newRule(w)).id}` }),
    expect: projectManagers(204),
  },
  'GET /rules/:id/runs': {
    request: async (w) => ({ path: `${w.base}/rules/${(await newRule(w)).id}/runs` }),
    expect: issueWriters(200),
  },
  'GET /projects/:key/members': {
    request: (w) => ({ path: `${w.base}/projects/MED/members` }),
    expect: projectMembers(200),
  },
  'PUT /projects/:key/members/:id': {
    request: async (w) => ({
      path: `${w.base}/projects/MED/members/${(await newMember(w)).id}`,
      body: { role: 'developer' },
    }),
    expect: projectManagers(200),
  },
  'DELETE /projects/:key/members/:id': {
    request: async (w) => {
      const person = await newMember(w);
      const path = `${w.base}/projects/MED/members/${person.id}`;
      await w.manager.put(path, { role: 'developer' }).expect(200);
      return { path };
    },
    expect: projectManagers(204),
  },
  'GET /projects/:key/activity': {
    request: (w) => ({ path: `${w.base}/projects/MED/activity` }),
    expect: projectMembers(200),
  },
  'GET /projects/:key/board': {
    request: (w) => ({ path: `${w.base}/projects/MED/board` }),
    expect: projectMembers(200),
  },
  'GET /claude-changes': {
    request: (w) => ({ path: `${w.base}/claude-changes` }),
    expect: everyone(200),
  },
  'GET /projects/:key/backlog': {
    request: (w) => ({ path: `${w.base}/projects/MED/backlog` }),
    expect: projectMembers(200),
  },
  'POST /projects/:key/suggestions': {
    request: (w) => ({
      path: `${w.base}/projects/MED/suggestions`,
      body: { title: 'Sort by the earliest date', type: 'task' },
    }),
    expect: issueWriters(200),
  },
  'POST /projects/:key/suggestions/backlog': {
    request: (w) => ({
      path: `${w.base}/projects/MED/suggestions/backlog`,
      body: { sprintId: null },
    }),
    expect: issueWriters(200),
  },
  'POST /projects/:key/ticket-check': {
    request: (w) => ({
      path: `${w.base}/projects/MED/ticket-check`,
      body: { title: 'Refunds', type: 'task' },
    }),
    expect: issueWriters(200),
  },
  // With AI off, those who may use it hear that it is off. The others hear what they always do.
  'POST /projects/:key/ticket-check/translated': {
    request: (w) => ({
      path: `${w.base}/projects/MED/ticket-check/translated`,
      body: { title: 'টাকা ফেরত', description: 'টাকা ফেরত দিন।', type: 'task' },
    }),
    expect: issueWriters(409),
  },
  'POST /projects/:key/ticket-check/write': {
    request: (w) => ({
      path: `${w.base}/projects/MED/ticket-check/write`,
      body: { title: 'Refunds', type: 'task', want: 'end' },
    }),
    expect: issueWriters(409),
  },
  'GET /projects/:key/sprints': {
    request: (w) => ({ path: `${w.base}/projects/MED/sprints` }),
    expect: projectMembers(200),
  },
  'POST /projects/:key/sprints': {
    request: (w) => ({
      path: `${w.base}/projects/MED/sprints`,
      body: { name: `Next ${randomUUID()}` },
    }),
    expect: projectManagers(201),
  },
  'PATCH /sprints/:id': {
    request: async (w) => ({ path: await newSprint(w), body: { goal: 'Ship it' } }),
    expect: projectManagers(200),
  },
  'POST /sprints/:id/start': {
    request: async (w) => ({ path: `${await newSprint(w)}/start` }),
    expect: projectManagers(200),
  },
  'POST /sprints/:id/complete': {
    request: async (w) => ({
      path: `${await newSprint(w, true)}/complete`,
      body: { moveUnfinishedTo: 'backlog' },
    }),
    expect: projectManagers(200),
  },
  'GET /issues': {
    request: (w) => ({ path: `${w.base}/issues?project=MED` }),
    expect: projectMembers(200),
  },
  'POST /issues': {
    request: (w) => ({
      path: `${w.base}/issues`,
      body: { project: 'MED', type: 'story', title: 'New' },
    }),
    expect: issueWriters(201),
  },
  'GET /issues/:key': {
    request: async (w) => ({ path: `${w.base}/issues/${(await newIssue(w)).key}` }),
    expect: projectMembers(200),
  },
  'PATCH /issues/:key': {
    request: async (w) => {
      const { key, version } = await newIssue(w);
      return { path: `${w.base}/issues/${key}`, body: { version, title: 'Changed' } };
    },
    expect: issueWriters(200),
  },
  'POST /issues/:key/move': {
    request: async (w) => {
      const first = await newIssue(w);
      const { key, version, status } = await newIssue(w);
      return {
        path: `${w.base}/issues/${key}/move`,
        body: { version, statusId: status.id, before: first.key },
      };
    },
    expect: issueWriters(200),
  },
  'POST /issues/:key/archive': {
    request: async (w) => ({ path: `${w.base}/issues/${(await newIssue(w)).key}/archive` }),
    expect: issueWriters(200),
  },
  'POST /issues/:key/restore': {
    request: async (w) => {
      const path = `${w.base}/issues/${(await newIssue(w)).key}`;
      await w.developer.post(`${path}/archive`).expect(200);
      return { path: `${path}/restore` };
    },
    expect: issueWriters(200),
  },
  'POST /issues/:key/pull-requests': {
    request: async (w) => {
      const { url, key } = await newPull(w);
      return { path: `${w.base}/issues/${key}/pull-requests`, body: { url } };
    },
    expect: issueWriters(201),
  },
  'DELETE /issues/:key/pull-requests/:id': {
    request: async (w) => {
      const { url, key } = await newPull(w);
      const path = `${w.base}/issues/${key}/pull-requests`;
      const { body } = await w.developer.post(path, { url }).expect(201);
      return {
        path: `${path}/${(body as { pullRequests: { id: string }[] }).pullRequests[0]!.id}`,
      };
    },
    expect: issueWriters(204),
  },
  'GET /issues/:key/activity': {
    request: async (w) => ({ path: `${w.base}/issues/${(await newIssue(w)).key}/activity` }),
    expect: projectMembers(200),
  },
  'POST /issues/:key/catch-up': {
    request: async (w) => ({ path: `${w.base}/issues/${(await newIssue(w)).key}/catch-up` }),
    expect: projectMembers(200),
  },
  // There is nothing to read, which only those who may use AI hear.
  'POST /issues/:key/catch-up/discussion': {
    request: async (w) => ({
      path: `${w.base}/issues/${(await newIssue(w)).key}/catch-up/discussion`,
    }),
    expect: issueWriters(409),
  },
  'POST /projects/:key/attachments': {
    request: async (w) => ({
      path: `${w.base}/projects/MED/attachments`,
      body: { name: 'notes.txt', bytes: 5, issue: (await newIssue(w)).key },
    }),
    expect: issueWriters(201),
  },
  // Until it is complete, a file is only there for the person who sends it.
  'PUT /attachments/:id/parts/:part': {
    request: async (w) => ({ path: `${await newAttachment(w, false)}/parts/1`, part: 'Hello' }),
    expect: { ...everyone(404), developer: 200 },
  },
  'GET /attachments/:id/file': {
    request: async (w) => ({ path: `${await newAttachment(w, true)}/file` }),
    expect: projectMembers(200),
  },
  'DELETE /attachments/:id': {
    request: async (w) => ({ path: await newAttachment(w, true) }),
    expect: issueWriters(204),
  },
  'POST /issues/:key/comments': {
    request: async (w) => ({
      path: `${w.base}/issues/${(await newIssue(w)).key}/comments`,
      body: { body: 'Looks good' },
    }),
    expect: projectMembers(201),
  },
  // The developer wrote these. Nobody else may touch them, not even an admin.
  'PATCH /comments/:id': {
    request: async (w) => ({ path: await newComment(w), body: { body: 'Edited' } }),
    expect: { ...everyone(403), member: 404, developer: 200 },
  },
  'DELETE /comments/:id': {
    request: async (w) => ({ path: await newComment(w) }),
    expect: { ...everyone(403), member: 404, developer: 204 },
  },
  'GET /projects/:key/time': {
    request: (w) => ({ path: `${w.base}/projects/MED/time` }),
    expect: issueWriters(200),
  },
  'GET /projects/:key/time.csv': {
    request: (w) => ({ path: `${w.base}/projects/MED/time.csv?from=2026-12-01&to=2026-12-31` }),
    expect: projectManagers(200),
  },
  'POST /issues/:key/time': {
    request: async (w) => ({
      path: `${w.base}/issues/${(await newIssue(w)).key}/time`,
      body: { minutes: 90, note: 'Pairing' },
    }),
    expect: issueWriters(201),
  },
  // The developer's own. A viewer can't know that it exists.
  'PATCH /time/:id': {
    request: async (w) => ({ path: await newEntry(w), body: { minutes: 60 } }),
    expect: { ...issueWriters(200), viewer: 404 },
  },
  'DELETE /time/:id': {
    request: async (w) => ({ path: await newEntry(w) }),
    expect: { ...issueWriters(204), viewer: 404 },
  },
  'POST /projects/:key/timesheets/:week/submit': {
    request: async (w) => ({ path: `${(await newSheet(w, 'open')).path}/submit` }),
    expect: issueWriters(204),
  },
  // The developer submitted it, so nobody else has a week to take back.
  'POST /projects/:key/timesheets/:week/withdraw': {
    request: async (w) => ({ path: `${(await newSheet(w)).path}/withdraw` }),
    expect: { ...issueWriters(409), developer: 204 },
  },
  'POST /projects/:key/timesheets/:week/:user/approve': {
    request: async (w) => ({ path: `${(await newSheet(w)).theirs}/approve` }),
    expect: projectManagers(204),
  },
  'POST /projects/:key/timesheets/:week/:user/return': {
    request: async (w) => ({
      path: `${(await newSheet(w)).theirs}/return`,
      body: { reason: 'Tuesday is missing' },
    }),
    expect: projectManagers(204),
  },
  'POST /projects/:key/timesheets/:week/:user/reopen': {
    request: async (w) => ({
      path: `${(await newSheet(w, 'approved')).theirs}/reopen`,
      body: { reason: 'Tuesday is missing' },
    }),
    expect: projectManagers(204),
  },
  'GET /projects/:key/reports/:sprint': {
    request: (w) => ({ path: `${w.base}/projects/MED/reports/current` }),
    expect: projectManagers(200),
  },
  'GET /projects/:key/report.csv': {
    request: async (w) => ({
      path: `${w.base}/projects/MED/report.csv?sprint=${(await newSprint(w)).split('/').at(-1)}`,
    }),
    expect: projectManagers(200),
  },
};
