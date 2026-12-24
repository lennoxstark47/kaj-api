import { beforeAll, describe, expect, it } from 'vitest';
import type { Claude } from './tool-cases.js';
import { newSprint } from './route-cases.js';
import { claudeOf } from './helpers/claude.js';
import { createWorld, type World } from './helpers/world.js';

let world: World;
let manager: Claude;
let developer: Claude;
let settings: string;

beforeAll(async () => {
  world = await createWorld();
  settings = `${world.base}/projects/MED`;
  [manager, developer] = await Promise.all([
    claudeOf(world.manager, world),
    claudeOf(world.developer, world),
  ]);
  await developer.ok('create_issues', {
    project: 'MED',
    issues: [{ title: 'Photo upload', points: 3, estimate_minutes: 720 }, { title: 'Other' }],
  });
});

describe('log_time', () => {
  it('says how much is now logged against the estimate', async () => {
    await manager.ok('log_time', { key: 'MED-1', minutes: 240, date: '2026-12-15' });
    const { time, ...answer } = await developer.ok('log_time', {
      key: 'med-1',
      minutes: 90,
      note: 'Retry on slow networks',
    });
    expect(time).toMatchObject({
      person: 'Developer',
      minutes: 90,
      note: 'Retry on slow networks',
      issue: { key: 'MED-1' },
    });
    expect(answer).toMatchObject({ issue_logged_minutes: 330, issue_estimate_minutes: 720 });
    // A person sees that it came through Claude.
    const { body } = await world.developer.get(`${settings}/time?person=me`).expect(200);
    expect(body.entries[0]).toMatchObject({ id: time.entry, throughClaude: true });
  });

  it('refuses a missing amount, a day to come and another person', async () => {
    expect((await developer.use('log_time', { key: 'MED-1' })).error).toMatch(/minutes/);
    expect(
      (await developer.use('log_time', { key: 'MED-1', minutes: 5, date: '2099-01-01' })).error,
    ).toMatch(/day/);
    // There is no field for whose time it is, so it is always the owner's.
    const { time } = await manager.ok('log_time', {
      key: 'MED-2',
      minutes: 5,
      person: 'Developer',
    });
    expect(time.person).toBe('Manager');
  });

  it('creates nothing new when the request is repeated', async () => {
    const input = { key: 'MED-2', minutes: 25, request_id: 'once' };
    const first = await developer.ok('log_time', input);
    expect(await developer.ok('log_time', input)).toEqual(first);
    expect((await developer.ok('list_time', { issue: 'MED-2' })).total_minutes).toBe(25);
    expect((await developer.use('log_time', { ...input, minutes: 30 })).error).toBeTruthy();
  });

  it('describes to Claude that time must be true', async () => {
    const { tools } = await import('../src/mcp/tools.js');
    const { description } = tools.find((tool) => tool.name === 'log_time')!;
    expect(description).toMatch(/Only log time they stated/);
    expect(description).toMatch(/Never guess/);
  });
});

describe('update_time', () => {
  it('corrects, removes and brings back your own entry', async () => {
    const { time } = await developer.ok('log_time', { key: 'MED-2', minutes: 60 });
    const change = (changes: object) =>
      developer.ok('update_time', { entry: time.entry, ...changes });
    const before = (await change({ minutes: 60 })).issue_logged_minutes as number;
    expect(await change({ minutes: 45, note: 'Shorter' })).toMatchObject({
      time: { minutes: 45, note: 'Shorter', removed: false },
      issue_logged_minutes: before - 15,
    });
    expect(await change({ removed: true })).toMatchObject({
      time: { removed: true },
      issue_logged_minutes: before - 60,
    });
    expect((await developer.use('update_time', { entry: time.entry, minutes: 5 })).error).toMatch(
      /doesn't exist/,
    );
    expect(await change({ removed: false })).toMatchObject({
      time: { minutes: 45, removed: false },
      issue_logged_minutes: before - 15,
    });
    expect((await developer.use('update_time', { entry: time.entry })).error).toMatch(
      /Send something/,
    );
  });

  it("never someone else's, even for a project manager or admin", async () => {
    const { time } = await developer.ok('log_time', { key: 'MED-2', minutes: 60 });
    const admin = await claudeOf(world.admin, world);
    for (const claude of [manager, admin]) {
      for (const change of [{ minutes: 1 }, { removed: true }]) {
        const { error } = await claude.use('update_time', { entry: time.entry, ...change });
        expect(error).toMatch(/only change your own time.+in the web app/);
      }
    }
    const mine = await manager.ok('log_time', { key: 'MED-2', minutes: 60 });
    const { error } = await developer.use('update_time', { entry: mine.time.entry, minutes: 1 });
    expect(error).toMatch(/doesn't exist/);
  });
});

describe('list_time', () => {
  it('gives a developer their own time, and says what is left out', async () => {
    const all = await developer.ok('list_time', { project: 'MED', group_by: 'person' });
    expect(all.totals.map((row: { name: string }) => row.name)).toEqual(['Developer']);
    expect(all.left_out).toEqual([expect.stringMatching(/^MED doesn't share time\./)]);
    expect((await developer.ok('list_time', { person: 'me' })).left_out).toEqual([]);
    const { entries, total_minutes, left_out } = await developer.ok('list_time', {
      person: 'Manager',
    });
    expect({ entries, total_minutes }).toEqual({ entries: [], total_minutes: 0 });
    expect(left_out).toHaveLength(1);
    // The same words whether or not the person logged any time.
    const admin = await developer.ok('list_time', { person: 'Admin' });
    expect(admin.left_out).toEqual(left_out);
  });

  it('gives a manager everyone, with totals that cover every page', async () => {
    const first = await manager.ok('list_time', { project: 'MED', limit: 2, group_by: 'issue' });
    expect(first.left_out).toEqual([]);
    expect(first.entries).toHaveLength(2);
    const second = await manager.ok('list_time', {
      project: 'MED',
      limit: 2,
      cursor: first.next_cursor,
    });
    expect(second.total_minutes).toBe(first.total_minutes);
    expect(second.entries[0].entry).not.toBe(first.entries[0].entry);
    const sum = first.totals.reduce((n: number, row: { minutes: number }) => n + row.minutes, 0);
    expect(sum).toBe(first.total_minutes);
    const weeks = await manager.ok('list_time', { group_by: 'week', to: '2026-12-20' });
    expect(weeks.totals).toEqual([{ name: '2026-12-14', minutes: 240 }]);
  });

  it('says from when time is shared', async () => {
    await world.manager.patch(settings, { timeShared: true }).expect(200);
    await manager.ok('log_time', { key: 'MED-1', minutes: 7, note: 'Seen by all' });
    const { entries, left_out } = await developer.ok('list_time', { person: 'Manager' });
    expect(entries.map((entry: { minutes: number }) => entry.minutes)).toEqual([7]);
    expect(left_out[0]).toMatch(/^MED shares time that was logged after 20\d\d-/);
    await world.manager.patch(settings, { timeShared: false }).expect(200);
  });
});

describe('a locked week', () => {
  it('says its status and what to do', async () => {
    await world.manager.patch(settings, { timesheetApproval: true }).expect(200);
    const { time } = await developer.ok('log_time', {
      key: 'MED-1',
      minutes: 30,
      date: '2026-12-09',
    });
    const week = `${settings}/timesheets/2026-12-07`;
    const attempts = async (says: RegExp) => {
      for (const [name, input] of [
        ['log_time', { key: 'MED-1', minutes: 30, date: '2026-12-08' }],
        ['update_time', { entry: time.entry, minutes: 5 }],
        ['update_time', { entry: time.entry, note: 'New' }],
        ['update_time', { entry: time.entry, date: '2026-12-15' }],
        ['update_time', { entry: time.entry, removed: true }],
      ] as const) {
        expect((await developer.use(name, input)).error, name).toMatch(says);
      }
      const { entries } = await developer.ok('list_time', { to: '2026-12-13' });
      return entries.map((entry: Record<string, unknown>) => [entry.minutes, entry.week_status]);
    };
    await world.developer.post(`${week}/submit`).expect(204);
    expect(await attempts(/7 December is submitted.+[Ww]ithdraw/)).toEqual([[30, 'submitted']]);
    await world.manager.post(`${week}/${world.developer.id}/approve`).expect(204);
    expect(await attempts(/7 December is approved.+project manager to reopen/)).toEqual([
      [30, 'approved'],
    ]);
    await world.manager.patch(settings, { timesheetApproval: false }).expect(200);
    expect(
      (await developer.ok('list_time', { to: '2026-12-13' })).entries[0].week_status,
    ).toBeNull();
  });
});

describe('get_report', () => {
  it('gives a manager the figures of the Reports screen', async () => {
    const none = await manager.ok('get_report', { project: 'MED' });
    expect(none).toMatchObject({ sprint: null, progress: null, burndown: null, workload: [] });
    await newSprint(world, true);
    await manager.ok('update_issues', { keys: ['MED-1', 'MED-2'], changes: { sprint: 'current' } });
    const report = await manager.ok('get_report', { project: 'Medicine' });
    const { body } = await world.manager.get(`${settings}/reports/current`).expect(200);
    expect(report.progress).toMatchObject({
      points: 3,
      points_done: 0,
      logged_minutes: body.progress.minutes,
      estimate_minutes: 720,
      issues_without_estimate: 1,
    });
    expect(report.time).toHaveLength(2);
    expect(report.workload.at(-1)).toMatchObject({ person: null, open_issues: 2, open_points: 3 });
    const part = await manager.ok('get_report', { project: 'MED', sections: ['status'] });
    expect(Object.keys(part).sort()).toEqual([
      'notice',
      'project',
      'sprint',
      'status',
      'today',
      'url',
    ]);
  });

  it('tells a developer what they can use instead', async () => {
    expect((await developer.use('get_report', { project: 'MED' })).error).toBe(
      'Reports are for project managers of MED. You can use `search_issues` for sprint progress and `list_time` for your own time.',
    );
    const viewer = await claudeOf(world.viewer, world);
    const { error } = await viewer.use('get_report', { project: 'MED' });
    expect(error).toMatch(/`search_issues` for sprint progress\.$/);
  });
});
