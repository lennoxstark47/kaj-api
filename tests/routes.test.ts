import { readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { routes } from '../src/http/routes.js';
import { projectPermissionNames, workspacePermissionNames } from '../src/services/permissions.js';
import { call, parts } from './helpers/check-routes.js';
import { nobody } from './helpers/world.js';
import { publicRoutes, sessionRoutes, workspaceRoutes } from './route-cases.js';

const prefix = '/api/v1/w/:workspace';
const nameOf = (route: { method: string; path: string }) =>
  `${route.method.toUpperCase()} ${route.path}`;
const shortName = (route: { method: string; path: string }) =>
  `${route.method.toUpperCase()} ${route.path.slice(prefix.length)}`;

describe('the list of routes', () => {
  it('has a test case for every route, and none for routes that are gone', () => {
    const ofKind = (kind: string) => routes.filter((route) => route.access.kind === kind);
    expect(ofKind('public').map(nameOf).sort()).toEqual([...publicRoutes].sort());
    expect(ofKind('session').map(nameOf).sort()).toEqual([...sessionRoutes].sort());
    expect(ofKind('workspace').map(shortName).sort()).toEqual(Object.keys(workspaceRoutes).sort());
  });

  it('is checked by one test file for each part', async () => {
    const files = (await readdir('tests')).filter((name) => /^routes-\d+\.test\.ts$/.test(name));
    expect(files.sort()).toEqual(
      Array.from({ length: parts }, (_, index) => `routes-${index + 1}.test.ts`),
    );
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
