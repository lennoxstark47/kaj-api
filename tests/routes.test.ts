import { beforeAll, describe, expect, it } from 'vitest';
import { routes } from '../src/http/routes.js';
import { projectPermissionNames, workspacePermissionNames } from '../src/services/permissions.js';
import { createWorld, nobody, asOwner, type Person, type World } from './helpers/world.js';
import { publicRoutes, sessionRoutes, workspaceRoutes } from './route-cases.js';

const prefix = '/api/v1/w/:workspace';
const nameOf = (route: { method: string; path: string }) =>
  `${route.method.toUpperCase()} ${route.path}`;
const shortName = (route: { method: string; path: string }) =>
  `${route.method.toUpperCase()} ${route.path.slice(prefix.length)}`;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
const call = (person: Person, name: string, request: { path: string; body?: object }) => {
  const method = name.split(' ')[0]!.toLowerCase() as Method;
  return person[method](request.path, request.body);
};

/** Everything in a workspace, to prove that a refused request changed nothing. */
const contents = (world: World) =>
  asOwner(
    `select 'm' as t, md5(string_agg(m::text, '|' order by id)) as h from memberships m where workspace_id = $1
     union all select 'i', md5(string_agg(i::text, '|' order by id)) from invitations i where workspace_id = $1
     union all select 'p', md5(string_agg(p::text, '|' order by id)) from projects p where workspace_id = $1
     union all select 'pm', md5(string_agg(x::text, '|' order by id)) from project_members x where workspace_id = $1
     union all select 'a', md5(string_agg(a::text, '|' order by id)) from activity a where workspace_id = $1`,
    [world.workspaceId],
  );

describe('the list of routes', () => {
  it('has a test case for every route, and none for routes that are gone', () => {
    const ofKind = (kind: string) => routes.filter((route) => route.access.kind === kind);
    expect(ofKind('public').map(nameOf).sort()).toEqual([...publicRoutes].sort());
    expect(ofKind('session').map(nameOf).sort()).toEqual([...sessionRoutes].sort());
    expect(ofKind('workspace').map(shortName).sort()).toEqual(Object.keys(workspaceRoutes).sort());
  });

  it('names a real permission or a reason for every route', () => {
    const known: string[] = [...workspacePermissionNames, ...projectPermissionNames];
    for (const route of routes) {
      const { access } = route;
      if (access.kind === 'workspace') {
        expect(known, nameOf(route)).toContain(access.permission);
        expect(route.path.startsWith(prefix), nameOf(route)).toBe(true);
      } else {
        expect(route.path.includes(':workspace'), nameOf(route)).toBe(false);
        if (access.kind === 'public') expect(access.reason, nameOf(route)).toBeTruthy();
      }
    }
  });
});

describe('routes about yourself', () => {
  it.each(sessionRoutes)('%s needs a sign-in', async (name) => {
    const response = await call(nobody(), name, { path: name.split(' /api/v1')[1]! });
    expect(response.status).toBe(401);
  });
});

describe.each(Object.entries(workspaceRoutes))('%s', (name, routeCase) => {
  let world: World;
  let other: World;
  beforeAll(async () => {
    [world, other] = await Promise.all([createWorld(), createWorld()]);
  });

  it('needs a sign-in', async () => {
    const response = await call(nobody(), name, await routeCase.request(world));
    expect(response.status).toBe(401);
  });

  it('looks missing from another workspace, to every role, and changes nothing', async () => {
    const request = await routeCase.request(world);
    const before = await contents(world);
    for (const role of ['admin', 'manager', 'developer', 'viewer', 'member'] as const) {
      const response = await call(other[role], name, request);
      expect(response.status, role).toBe(404);
      expect(JSON.stringify(response.body)).not.toContain(world.slug);
    }
    expect(await contents(world)).toEqual(before);
  });

  it("can't reach another workspace's rows through your own address", async () => {
    // The same ids, sent to the workspace where this person is an admin.
    const request = await routeCase.request(world);
    if (!/:id/.test(name)) return;
    const before = await contents(world);
    const response = await call(other.admin, name, {
      ...request,
      path: request.path.replace(world.slug, other.slug),
    });
    expect(response.status).toBe(404);
    expect(await contents(world)).toEqual(before);
  });

  it.each(Object.entries(routeCase.expect))('answers %s with %i', async (role, status) => {
    const request = await routeCase.request(world);
    const before = await contents(world);
    const response = await call(world[role as keyof typeof routeCase.expect], name, request);
    expect(response.status, response.text).toBe(status);
    if (status >= 400) expect(await contents(world)).toEqual(before);
  });
});
