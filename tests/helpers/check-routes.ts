import { beforeAll, describe, expect, it } from 'vitest';
import { workspaceRoutes } from '../route-cases.js';
import { asOwner, createWorld, nobody, type Person, type World } from './world.js';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
export const call = (
  person: Person,
  name: string,
  request: { path: string; body?: object; file?: { name: string; text: string }; part?: string },
) => {
  if (request.file) return person.upload(request.path, request.file.name, request.file.text);
  if (request.part !== undefined) return person.sendPart(request.path, request.part);
  const method = name.split(' ')[0]!.toLowerCase() as Method;
  return person[method](request.path, request.body);
};

/** Everything in a workspace, to prove that a refused request changed nothing. */
export const contents = (world: World) =>
  asOwner(
    `select 'm' as t, md5(string_agg(m::text, '|' order by id)) as h from memberships m where workspace_id = $1
     union all select 'i', md5(string_agg(i::text, '|' order by id)) from invitations i where workspace_id = $1
     union all select 'p', md5(string_agg(p::text, '|' order by id)) from projects p where workspace_id = $1
     union all select 'pm', md5(string_agg(x::text, '|' order by id)) from project_members x where workspace_id = $1
     union all select 'st', md5(string_agg(s::text, '|' order by id)) from statuses s where workspace_id = $1
     union all select 'wt', md5(string_agg(x::text, '|' order by id)) from workflow_transitions x where workspace_id = $1
     union all select 'bc', md5(string_agg(b::text, '|' order by id)) from board_columns b where workspace_id = $1
     union all select 'n', md5(string_agg(n::text, '|' order by id)) from issues n where workspace_id = $1
     union all select 's', md5(string_agg(s::text, '|' order by id)) from sprints s where workspace_id = $1
     union all select 'sd', md5(string_agg(s::text, '|' order by id)) from sprint_days s where workspace_id = $1
     union all select 'l', md5(string_agg(l::text, '|' order by id)) from labels l where workspace_id = $1
     union all select 'il', md5(string_agg(x::text, '|' order by id)) from issue_labels x where workspace_id = $1
     union all select 'c', md5(string_agg(c::text, '|' order by id)) from comments c where workspace_id = $1
     union all select 'te', md5(string_agg(x::text, '|' order by id)) from time_entries x where workspace_id = $1
     union all select 'ts', md5(string_agg(x::text, '|' order by id)) from timesheets x where workspace_id = $1
     union all select 't', md5(string_agg(t::text, '|' order by id)) from access_tokens t where workspace_id = $1
     union all select 'k', md5(string_agg(k::text, '|' order by id)) from request_keys k where workspace_id = $1
     union all select 'j', md5(string_agg(j::text, '|' order by id)) from jobs j where workspace_id = $1
     union all select 'gi', md5(string_agg(g::text, '|' order by id)) from github_installations g where workspace_id = $1
     union all select 'gr', md5(string_agg(g::text, '|' order by id)) from github_repositories g where workspace_id = $1
     union all select 'pr', md5(string_agg(g::text, '|' order by id)) from project_repositories g where workspace_id = $1
     union all select 'pu', md5(string_agg(g::text, '|' order by id)) from pull_requests g where workspace_id = $1
     union all select 'pc', md5(string_agg(g::text, '|' order by id)) from pull_request_commits g where workspace_id = $1
     union all select 'pt', md5(string_agg(g::text, '|' order by id)) from pull_request_tries g where workspace_id = $1
     union all select 'ip', md5(string_agg(g::text, '|' order by id)) from issue_pull_requests g where workspace_id = $1
     union all select 'ar', md5(string_agg(g::text, '|' order by id)) from automation_rules g where workspace_id = $1
     union all select 'au', md5(string_agg(g::text, '|' order by id)) from automation_runs g where workspace_id = $1
     union all select 'gs', md5(string_agg(g::text, '|' order by id)) from github_sign_ins g where workspace_id = $1
     union all select 'as', md5(string_agg(g::text, '|' order by id)) from ai_settings g where workspace_id = $1
     union all select 'aq', md5(string_agg(g::text, '|' order by id)) from ai_requests g where workspace_id = $1
     union all select 'aa', md5(string_agg(g::text, '|' order by id)) from ai_answers g where workspace_id = $1
     union all select 'pd', md5(string_agg(g::text, '|' order by id)) from project_drafts g where workspace_id = $1
     union all select 'im', md5(string_agg(g::text, '|' order by id)) from project_imports g where workspace_id = $1
     union all select 'ip2', md5(string_agg(g::text, '|' order by id)) from project_import_parts g where workspace_id = $1
     union all select 'at', md5(string_agg(g::text, '|' order by id)) from attachments g where workspace_id = $1
     union all select 'w', md5(w::text) from workspaces w where id = $1
     union all select 'a', md5(string_agg(a::text, '|' order by id)) from activity a where workspace_id = $1`,
    [world.workspaceId],
  );

/**
 * Calls routes from the wrong workspace and as every role. The list is dealt out over several test
 * files, which run at the same time. Each file names its part, and tests/routes.test.ts counts them.
 */
export const parts = 3;
export function checkRoutes(part: number) {
  const mine = Object.entries(workspaceRoutes).filter((_, index) => index % parts === part - 1);
  describe.each(mine)('%s', (name, routeCase) => {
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
      if (!/:id|^\w+ \/issues\/:key/.test(name)) return;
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
}
