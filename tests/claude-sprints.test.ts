import { beforeEach, describe, expect, it } from 'vitest';
import { claudeOf } from './helpers/claude.js';
import { createWorld, type World } from './helpers/world.js';
import type { Claude } from './tool-cases.js';

let world: World;
let manager: Claude;
let developer: Claude;
beforeEach(async () => {
  world = await createWorld();
  [manager, developer] = await Promise.all([
    claudeOf(world.manager, world),
    claudeOf(world.developer, world),
  ]);
});
const project = 'MED';

describe('sprints through Claude', () => {
  it('runs a sprint from plan to end, and says what moved', async () => {
    await manager.ok('create_sprint', { project, name: 'Sprint 1', goal: 'Refunds' });
    await manager.ok('create_sprint', { project, name: 'Sprint 2' });
    await developer.ok('create_issues', {
      project,
      issues: [
        { title: 'Finished', points: 3, status: 'Done', sprint: 'sprint 1' },
        { title: 'Halfway', points: 5, status: 'In progress', sprint: 'Sprint 1' },
        { title: 'Later', points: 8 },
      ],
    });

    const noEnd = await manager.use('start_sprint', { project, sprint: 'Sprint 1' });
    expect(noEnd.error).toBe('Choose an end date for Sprint 1');
    const started = await manager.ok('start_sprint', {
      project,
      sprint: 'Sprint 1',
      end: '2099-01-01',
    });
    expect(started.sprint).toMatchObject({ state: 'active', points: 8, points_done: 3 });
    expect((await developer.ok('get_project', { project })).active_sprint).toBe('Sprint 1');
    const second = await manager.use('start_sprint', { project, sprint: 'Sprint 2' });
    expect(second.error).toMatch(/Sprint 1 is still active in Medicine/);

    const left = await developer.ok('search_issues', {
      project,
      sprint: 'current',
      status_category: ['todo', 'active'],
    });
    expect(left.issues).toMatchObject([{ title: 'Halfway', sprint: 'Sprint 1' }]);

    const vague = await manager.use('complete_sprint', {
      project,
      sprint: 'current',
      move_unfinished_to: 'the next one',
    });
    expect(vague.error).toMatch(/"the next one" is not a sprint in MED\. .+Sprint 2/);
    const ended = await manager.ok('complete_sprint', {
      project,
      sprint: 'current',
      move_unfinished_to: 'Sprint 2',
    });
    expect(ended).toMatchObject({
      sprint: { name: 'Sprint 1', state: 'completed', points: 8, points_done: 3 },
      finished: 1,
      moved_to: 'Sprint 2',
      moved: [{ title: 'Halfway', sprint: 'Sprint 2' }],
    });
    const { sprints } = await developer.ok('list_sprints', { project });
    expect(sprints.map((s: { name: string; state: string }) => [s.name, s.state])).toEqual([
      ['Sprint 2', 'planned'],
      ['Sprint 1', 'completed'],
    ]);
  });

  it('tells a developer which role is needed, and that nothing happened', async () => {
    await manager.ok('create_sprint', { project, name: 'Sprint 1', end: '2099-01-01' });
    for (const [name, input] of [
      ['create_sprint', { project, name: 'Mine' }],
      ['start_sprint', { project, sprint: 'Sprint 1' }],
      ['complete_sprint', { project, sprint: 'current', move_unfinished_to: 'backlog' }],
    ] as const) {
      expect((await developer.use(name, input)).error, name).toMatch(
        /needs the role of project manager\./,
      );
    }
    expect((await developer.ok('list_sprints', { project })).sprints).toMatchObject([
      { name: 'Sprint 1', state: 'planned' },
    ]);
  });

  it('lets a developer move issues between sprints and the backlog', async () => {
    await manager.ok('create_sprint', { project, name: 'Sprint 1' });
    await developer.ok('create_issues', { project, issues: [{ title: 'One' }, { title: 'Two' }] });
    const keys = ['MED-1', 'MED-2'];
    const moved = await developer.ok('update_issues', { keys, changes: { sprint: 'Sprint 1' } });
    expect(moved.issues).toMatchObject([{ sprint: 'Sprint 1' }, { sprint: 'Sprint 1' }]);
    for (const sprint of ['backlog', null]) {
      const back = await developer.ok('update_issues', { keys: ['MED-1'], changes: { sprint } });
      expect(back.issues[0].sprint).toBeNull();
    }
    const unplanned = await developer.ok('search_issues', { project, sprint: 'backlog' });
    expect(unplanned.issues).toMatchObject([{ key: 'MED-1' }]);
    const none = await developer.use('update_issues', { keys, changes: { sprint: 'current' } });
    expect(none.error).toMatch(/No sprint is active in MED\. Active and planned sprints: Sprint 1/);
  });

  it('plans a sprint once when the same request is repeated, and shows it in history', async () => {
    const input = { project, name: 'Sprint 1', request_id: 'one' };
    const first = await manager.ok('create_sprint', input);
    expect(await manager.ok('create_sprint', input)).toEqual(first);
    expect((await manager.use('create_sprint', { project, name: 'sprint 1' })).error).toMatch(
      /already has a sprint called sprint 1/,
    );
    const { changes } = await manager.ok('list_activity', { project, via: 'claude' });
    expect(changes).toMatchObject([
      { action: 'sprint.created', by: 'Claude for Manager', new: 'Sprint 1' },
    ]);
  });
});
