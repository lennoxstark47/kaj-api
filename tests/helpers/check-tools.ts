import { beforeAll, describe, expect, it } from 'vitest';
import { hints } from '../../src/mcp/tool.js';
import { tools } from '../../src/mcp/tools.js';
import { contents } from './check-routes.js';
import { claudeOf } from './claude.js';
import { createWorld, type World } from './world.js';
import { toolCases, type Claude } from '../tool-cases.js';

const roles = ['admin', 'member', 'viewer', 'developer', 'manager'] as const;
const changes = (name: string) =>
  hints[tools.find((tool) => tool.name === name)!.kind].readOnlyHint === false;

/** Without the tokens themselves, whose "last used" changes with every call. */
const data = async (world: World) =>
  (await contents(world)).filter((row) => (row as { t: string }).t !== 't');

/** Calls tools as every role, from the wrong workspace, with bad input and with a read-only token. */
export const toolParts = 3;
export function checkTools(part: number) {
  const mine = Object.entries(toolCases).filter((_, index) => index % toolParts === part - 1);
  describe.each(mine)('%s', (name, toolCase) => {
    let world: World;
    let other: World;
    let claude: Record<(typeof roles)[number], Claude>;
    let own: () => Promise<string>;
    beforeAll(async () => {
      [world, other] = await Promise.all([createWorld(), createWorld()]);
      const made = await Promise.all(roles.map((role) => claudeOf(world[role], world)));
      claude = Object.fromEntries(roles.map((role, i) => [role, made[i]])) as typeof claude;
      own = async () => {
        const issue = { project: 'MED', type: 'task', title: 'A task' };
        return (await world.developer.post(`${world.base}/issues`, issue).expect(201)).body.key;
      };
      await own();
    });

    it.each(roles)('as %s', async (role) => {
      const input = await toolCase.input(await own(), world, role);
      await toolCase.arrange?.(world);
      const before = await data(world);
      const answer = await claude[role].use(name, input);
      const expected = toolCase.expect[role];
      if (expected === 'ok') {
        expect(answer.error).toBeUndefined();
        if (!changes(name)) expect(await data(world)).toEqual(before);
        return;
      }
      // Hidden must look the same as missing. Forbidden says who could do it.
      expect(answer.error).toMatch(
        expected === 'hidden'
          ? /doesn't exist, or you don't have access/
          : (toolCase.forbidden ?? /needs the role of/),
      );
      expect(await data(world)).toEqual(before);
    });

    it('explains bad input, and changes nothing', async () => {
      const [input, message] = toolCase.bad;
      const before = await data(world);
      const answer = await claude.manager.use(name, input);
      expect(answer.error ?? '').toMatch(message);
      expect(await data(world)).toEqual(before);
    });

    it("can't see or change anything of another workspace", async () => {
      // Everything here is called MED-1 there too, so look for a key that only exists here.
      let key = await own();
      while (Number(key.split('-')[1]) < 5) key = await own();
      await toolCase.arrange?.(world);
      const input = await toolCase.input(key, world, 'developer');
      const before = await data(world);
      const answer = await (await claudeOf(other.admin, other)).use(name, input);
      const text = JSON.stringify(answer.data ?? answer.error);
      expect(text).not.toContain(world.slug);
      expect(text).not.toContain('A task');
      if (JSON.stringify(input).includes(key) || 'entry' in input) {
        expect(answer.error).toMatch(/doesn't exist/);
      }
      expect(await data(world)).toEqual(before);
    });

    it('with a read-only token', async () => {
      const reader = await claudeOf(world.manager, world, false);
      const input = await toolCase.input(await own(), world, 'manager');
      await toolCase.arrange?.(world);
      const before = await data(world);
      const answer = await reader.use(name, input);
      if (!changes(name)) {
        expect(answer.error).toBeUndefined();
      } else {
        expect(answer.status).toBe(403);
        expect(answer.headers['www-authenticate']).toMatch(
          /^Bearer error="insufficient_scope".+scope="kaj:read kaj:write"/,
        );
      }
      expect(await data(world)).toEqual(before);
    });
  });
}
