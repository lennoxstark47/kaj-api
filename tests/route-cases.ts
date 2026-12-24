import { randomUUID } from 'node:crypto';
import { invite } from '../src/services/people.js';
import {
  createPerson,
  addToWorkspace,
  newAccessToken,
  type Person,
  type World,
} from './helpers/world.js';

type Request = { path: string; body?: object };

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

async function newIssue(world: World, fields: object = {}) {
  const { body } = await world.developer
    .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'A task', ...fields })
    .expect(201);
  return body as { key: string; version: number; status: { id: string } };
}
async function newComment(world: World) {
  const { key } = await newIssue(world);
  const { body } = await world.developer
    .post(`${world.base}/issues/${key}/comments`, { body: 'From the developer' })
    .expect(201);
  return `${world.base}/comments/${(body as { id: string }).id}`;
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
  'GET /issues/:key/activity': {
    request: async (w) => ({ path: `${w.base}/issues/${(await newIssue(w)).key}/activity` }),
    expect: projectMembers(200),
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
};
