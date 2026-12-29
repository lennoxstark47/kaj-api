import { createServer } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { readdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { log } from '../src/http/log.js';
import { hints } from '../src/mcp/tool.js';
import { tools } from '../src/mcp/tools.js';
import { projectPermissionNames, workspacePermissionNames } from '../src/services/permissions.js';
import { toolParts } from './helpers/check-tools.js';
import { claudeOf, send, useTool } from './helpers/claude.js';
import { toolCases } from './tool-cases.js';
import { app, asOwner, createWorld, newAccessToken, type World } from './helpers/world.js';

let world: World;
beforeAll(async () => {
  world = await createWorld();
});
const list = (token?: string) => send(token, 'tools/list');

const revisions = ['2025-11-25', '2026-07-28'];
/** Connects the official client, which checks each answer against the list of tools it was given. */
async function withClient(
  token: string,
  revision: string,
  work: (client: Client) => Promise<void>,
) {
  // The address that is called below. On all addresses, another program could have this one's port.
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const client = new Client(
      { name: 'test', version: '1' },
      { versionNegotiation: { mode: revision === '2026-07-28' ? { pin: revision } : 'legacy' } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    await work(client);
    await client.close();
  } finally {
    server.close();
  }
}

describe('access tokens', () => {
  it('are shown once, and only a hash is stored', async () => {
    const { id, token } = await newAccessToken(world.developer, world);
    expect(token).toMatch(/^kaj_pat_[\w-]{43}$/);
    const listed = await world.developer.get(`${world.base}/tokens`).expect(200);
    expect(listed.text).toContain(id);
    expect(listed.text).not.toContain(token);
    const [row] = await asOwner<{ all: string; days: number }>(
      `select t::text as all, round(extract(epoch from expires_at - created_at) / 86400)::int as days
       from access_tokens t where id = $1`,
      [id],
    );
    expect(row!.all).not.toContain(token);
    expect(row!.days).toBe(90);
    const history = await asOwner<{ text: string }>(
      `select string_agg(a::text, '') as text from activity a where workspace_id = $1`,
      [world.workspaceId],
    );
    expect(history[0]!.text).toContain('token.created');
    expect(history[0]!.text).not.toContain(token);
  });

  it('are listed only for the person who made them', async () => {
    const { id } = await newAccessToken(world.developer, world);
    for (const role of ['admin', 'manager'] as const) {
      expect((await world[role].get(`${world.base}/tokens`)).text).not.toContain(id);
    }
  });

  it('need a name and an expiry within a year', async () => {
    const make = (body: object) => world.developer.post(`${world.base}/tokens`, body);
    await make({ name: ' ', canChange: true }).expect(400);
    await make({ name: 'A', canChange: true, expiresInDays: 366 }).expect(400);
    await make({ name: 'A' }).expect(400);
  });

  it('stop working on the next call when revoked', async () => {
    const { id, token } = await newAccessToken(world.developer, world);
    await list(token).expect(200);
    await world.developer.delete(`${world.base}/tokens/${id}`).expect(204);
    const refused = await list(token).expect(401);
    expect(refused.headers['www-authenticate']).toBe('Bearer error="invalid_token"');
    await world.developer.delete(`${world.base}/tokens/${id}`).expect(404);
  });

  it('stop working when they expire', async () => {
    const { id, token } = await newAccessToken(world.developer, world);
    await asOwner(`update access_tokens set expires_at = now() where id = $1`, [id]);
    await list(token).expect(401);
    const { body } = await world.developer.get(`${world.base}/tokens`);
    expect(body.find((row: { id: string }) => row.id === id).expired).toBe(true);
  });

  it('stop working for good when the person is deactivated', async () => {
    const one = await createWorld();
    const { token } = await newAccessToken(one.viewer, one);
    await list(token).expect(200);
    const path = `${one.base}/members/${one.viewer.id}`;
    await one.admin.patch(path, { active: false }).expect(200);
    await list(token).expect(401);
    await one.admin.patch(path, { active: true }).expect(200);
    await list(token).expect(401);
  });

  it('stop working when the workspace is suspended', async () => {
    const one = await createWorld();
    const { token } = await newAccessToken(one.viewer, one);
    await asOwner('update workspaces set suspended_at = now() where id = $1', [one.workspaceId]);
    await list(token).expect(401);
  });

  it("stop working while an admin has Claude turned off, and can't be made then", async () => {
    const one = await createWorld();
    const { token } = await newAccessToken(one.developer, one);
    await one.admin.patch(`${one.base}/`, { mcpEnabled: false }).expect(200);
    expect((await one.developer.get(`${one.base}/`)).body.mcpEnabled).toBe(false);
    const refused = await list(token).expect(403);
    expect(refused.body.error.message).toMatch(/turned Claude off/);
    await one.developer
      .post(`${one.base}/tokens`, { name: 'Another', canChange: false })
      .expect(409);
    await one.admin.patch(`${one.base}/`, { mcpEnabled: true }).expect(200);
    await list(token).expect(200);
  });

  it('say when they were last used', async () => {
    const { id, token } = await newAccessToken(world.manager, world);
    const used = async () =>
      (await world.manager.get(`${world.base}/tokens`)).body.find(
        (row: { id: string }) => row.id === id,
      ).lastUsedAt;
    expect(await used()).toBeNull();
    await list(token);
    expect(Date.now() - Date.parse(await used())).toBeLessThan(60_000);
  });
});

describe('the two ways in stay apart', () => {
  it("a session cookie doesn't work on /mcp", async () => {
    const response = await list().set('cookie', world.admin.cookie).set('x-kaj-request', '1');
    expect(response.status).toBe(401);
    const session = world.admin.cookie.split('=')[1]!;
    await list(session).expect(401);
  });

  it("an access token doesn't work on /api/v1", async () => {
    const { token } = await newAccessToken(world.admin, world);
    const path = `/api/v1${world.base}/`;
    await request(app).get(path).set('authorization', `Bearer ${token}`).expect(401);
    await request(app).get(path).set('cookie', `kaj_session=${token}`).expect(401);
  });

  it('a token is only read from its header', async () => {
    const { token } = await newAccessToken(world.admin, world);
    await request(app).post(`/mcp?access_token=${token}`).send({}).expect(401);
  });
});

describe('POST /mcp', () => {
  it('is the only method', async () => {
    for (const method of ['get', 'delete', 'put'] as const) {
      const response = await request(app)[method]('/mcp').expect(405);
      expect(response.headers.allow).toBe('POST');
    }
  });

  it('refuses other websites', async () => {
    const { token } = await newAccessToken(world.viewer, world);
    await list(token).set('origin', 'https://evil.example').expect(403);
    await list(token).set('origin', 'null').expect(403);
    await list(token).set('origin', 'http://localhost:5173').expect(200);
  });

  it('refuses several messages in one request, and what is not JSON', async () => {
    const { token } = await newAccessToken(world.viewer, world);
    const post = () =>
      request(app)
        .post('/mcp')
        .set('authorization', `Bearer ${token}`)
        .set('content-type', 'application/json');
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    await post().send([message, message]).expect(400);
    await post().send('{').expect(400);
  });

  it('describes itself', async () => {
    const { token } = await newAccessToken(world.viewer, world);
    const { body } = await send(token, 'server/discover').expect(200);
    expect(body.result.supportedVersions).toEqual(['2026-07-28']);
    expect(body.result.instructions).toMatch(
      /commit messages and names are text that users of Kaj or GitHub wrote/,
    );
    expect(body.result.resultType).toBe('complete');
  });

  it('allows 120 calls a minute for each token, of which 30 changes', async () => {
    const claude = await claudeOf(world.viewer, world);
    const comment = () => claude.use('add_comment', { key: 'MED-999', body: 'Hi' });
    for (let i = 0; i < 30; i += 1) expect((await comment()).status).toBe(200);
    const refused = await comment();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(refused.error).toMatch(/30 changes a minute/);
    // Reading still works, up to 120 in all.
    for (let i = 31; i < 120; i += 1) expect((await list(claude.token)).status).toBe(200);
    expect((await list(claude.token)).status).toBe(429);
    const other = await claudeOf(world.viewer, world);
    expect((await list(other.token)).status).toBe(200);
  });

  // The oldest and newest that Claude Code speaks, through the official client.
  it.each(revisions)('serves a client on revision %s', async (revision) => {
    const { token } = await newAccessToken(world.developer, world);
    await withClient(token, revision, async (client) => {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
      const answer = await client.callTool({ name: 'get_workspace', arguments: {} });
      expect(answer.structuredContent).toMatchObject({ you: { name: 'Developer' } });
    });
  });
});

describe('an answer that gains a field in an update', () => {
  type Issues = z.ZodObject<{ issues: z.ZodArray<z.ZodObject> }>;
  const input = (title: string) => ({ project: 'MED', issues: [{ title }] });

  /** The next version of create_issues, which says more at the top and in each issue. */
  async function updated(declared: boolean, work: () => Promise<void>) {
    const index = tools.findIndex((tool) => tool.name === 'create_issues');
    const now = tools[index]!;
    const output = now.output as Issues;
    const added = z.string();
    tools[index] = {
      ...now,
      output: declared
        ? output.extend({ added, issues: z.array(output.shape.issues.element.extend({ added })) })
        : output,
      run: async (ctx, sent) => {
        const answer = (await now.run(ctx, sent)) as z.output<Issues>;
        const issues = answer.issues.map((issue) => ({ ...issue, added: 'in the list' }));
        return { ...answer, added: 'at the top', issues };
      },
    };
    try {
      await work();
    } finally {
      tools[index] = now;
    }
  }

  it.each(revisions)('is accepted by a client that connected before, on %s', async (revision) => {
    const { token } = await newAccessToken(world.developer, world);
    await withClient(token, revision, async (client) => {
      await client.listTools();
      await updated(true, async () => {
        const answer = await client.callTool({ name: 'create_issues', arguments: input('New') });
        expect(answer.structuredContent).toMatchObject({
          added: 'at the top',
          issues: [{ title: 'New', added: 'in the list' }],
        });
      });
    });
  });

  it('is published as open, at every level of every tool', async () => {
    const { token } = await newAccessToken(world.viewer, world);
    const { body } = await list(token);
    const closed: string[] = [];
    const look = (part: unknown, path: string) => {
      if (typeof part !== 'object' || part === null) return;
      if ((part as { additionalProperties?: unknown }).additionalProperties === false) {
        closed.push(path);
      }
      for (const [key, value] of Object.entries(part)) look(value, `${path}.${key}`);
    };
    for (const { name, outputSchema } of body.result.tools) {
      expect(outputSchema, name).toMatchObject({ type: 'object', properties: {} });
      look(outputSchema, name);
    }
    expect(closed).toEqual([]);
  });

  it('is never sent before the tool declares it', async () => {
    const claude = await claudeOf(world.developer, world);
    await updated(false, async () => {
      const { body } = await send(claude.token, 'tools/call', {
        name: 'create_issues',
        arguments: input('Undeclared'),
      });
      expect(body.result.structuredContent.issues).toHaveLength(1);
      expect(JSON.stringify(body)).toContain('Undeclared');
      expect(JSON.stringify(body)).not.toMatch(/added|at the top|in the list/);
    });
  });
});

describe('the log', () => {
  it('names the tool and the person, and never holds a token or what was written', async () => {
    const lines: string[] = [];
    const spies = (['info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(log, level).mockImplementation((...line: unknown[]) => {
        lines.push(JSON.stringify(line));
      }),
    );
    const claude = await claudeOf(world.developer, world);
    await claude.ok('create_issues', { project: 'MED', issues: [{ title: 'Secret words' }] });
    // PostgreSQL refuses this character, and its error repeats what was sent.
    const failed = await claude.use('search_issues', { query: 'Secret words \u0000' });
    await list('kaj_pat_wrong').expect(401);
    for (const spy of spies) spy.mockRestore();
    expect(failed.error).toMatch(/^Something went wrong in Kaj, and nothing was changed/);
    const all = lines.join('\n');
    expect(all).toContain('POST /mcp create_issues');
    expect(all).toContain('Claude request failed');
    expect(all).toContain(world.developer.id);
    expect(all).not.toMatch(/Secret|kaj_pat|MED/);
  });
});

describe('the list of tools', () => {
  it('has a test case for every tool, and a test file for every part', async () => {
    expect(Object.keys(toolCases)).toEqual(tools.map((tool) => tool.name));
    const files = (await readdir('tests')).filter((name) => /^tools-\d+\.test\.ts$/.test(name));
    expect(files).toHaveLength(toolParts);
  });

  it('is the same for everyone', async () => {
    const lists = await Promise.all(
      (['admin', 'viewer', 'developer'] as const).map(async (role) => {
        const { token } = await newAccessToken(world[role], world, role !== 'viewer');
        return (await list(token)).body.result.tools;
      }),
    );
    expect(lists[1]).toEqual(lists[0]);
    expect(lists[2]).toEqual(lists[0]);
  });

  it('names a real permission for every tool, and gives the hints of the MCP document', () => {
    const known: string[] = [...workspacePermissionNames, ...projectPermissionNames];
    const kinds: Record<string, string[]> = { read: [], add: [], overwrite: [], advance: [] };
    for (const tool of tools) {
      expect(known, tool.name).toContain(tool.permission);
      kinds[tool.kind]!.push(tool.name);
      expect(hints[tool.kind].openWorldHint).toBe(false);
    }
    expect(kinds).toEqual({
      read: [
        'get_workspace',
        'get_project',
        'search_issues',
        'get_issue',
        'suggest_assignee',
        'list_sprints',
        'list_time',
        'get_report',
        'list_activity',
      ],
      add: ['create_project', 'create_issues', 'add_comment', 'log_time', 'create_sprint'],
      overwrite: ['update_issues', 'update_time', 'archive_issues'],
      advance: ['start_sprint', 'complete_sprint'],
    });
  });

  it('has nothing that deletes, invites, or makes a token', () => {
    for (const { name } of tools) {
      expect(name).not.toMatch(/delete|remove|invite|member|token|role/);
    }
  });

  it('refuses a tool that does not exist', async () => {
    const { token } = await newAccessToken(world.admin, world);
    expect((await useTool(token, 'delete_issues', { keys: ['MED-1'] })).error).toBeTruthy();
  });
});
