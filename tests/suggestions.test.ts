import { generateNKeysBetween } from 'fractional-indexing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { backlogSuggestions, suggestions } from '../src/contract/index.js';
import { withWorkspace } from '../src/db/client.js';
import { triesJob } from '../src/services/github/kinds.js';
import { addJobOnce } from '../src/services/jobs.js';
import {
  fakeGithub,
  newCommit,
  runJobs,
  useRepository,
  type FakeGithub,
} from './helpers/github.js';
import {
  addToWorkspace,
  asOwner,
  createPerson,
  createWorld,
  type Person,
  type World,
} from './helpers/world.js';

/* Who could take an issue, as the web app gets it. */

type Answer = z.infer<typeof suggestions>;
type ListAnswer = z.infer<typeof backlogSuggestions>;

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

const statusId = async (name: string, project = 'MED') => {
  const { body } = await world.admin.get(`${world.base}/projects/${project}`).expect(200);
  return body.statuses.find((one: { name: string }) => one.name === name).id as string;
};
type Made = { id: string; key: string; version: number };
const create = async (title: string, fields: object = {}, by: Person = world.manager) => {
  const { body } = await by
    .post(`${world.base}/issues`, { project: 'MED', type: 'task', title, ...fields })
    .expect(201);
  return body as Made;
};
/** One that somebody finished, without ever moving it back. */
const finish = async (title: string, person: Person | null, fields: object = {}) =>
  create(title, { assigneeId: person?.id ?? null, statusId: await statusId('Done'), ...fields });
const log = (issue: Made, person: Person, minutes: number) =>
  person.post(`${world.base}/issues/${issue.key}/time`, { minutes }).expect(201);
const ask = async (body: object, by: Person = world.manager) =>
  (await by.post(`${world.base}/projects/MED/suggestions`, body).expect(200)).body as Answer;
const askList = async (sprintId: string | null = null, by: Person = world.manager) =>
  (await by.post(`${world.base}/projects/MED/suggestions/backlog`, { sprintId }).expect(200))
    .body as ListAnswer;
const likeIt = { title: 'Sort by the earliest date for the basket', type: 'task' };

describe('a suggestion', () => {
  it('names a person with reasons, the finished ones, the open ones and the points', async () => {
    const one = await finish('Sort by the earliest date for refunds', world.developer, {
      points: 3,
    });
    const two = await finish('Sort by the earliest date for delivery fees', world.developer, {
      points: 3,
    });
    const three = await finish('Sort by the earliest date for invoices', world.manager, {
      points: 5,
    });
    await finish('Hide most of a phone number', world.manager);
    const open = await create('Sort by the earliest date for the pharmacy list', { points: 2 });
    await create('Something else', { assigneeId: world.developer.id, points: 8 });
    await log(one, world.developer, 120);
    await log(two, world.developer, 240);

    const answer = await ask(likeIt);
    expect(answer).toMatchObject({
      finished: 4,
      little: false,
      person: {
        id: world.developer.id,
        name: 'Developer',
        openPoints: 8,
        reason:
          'Finished 2 issues like this one. Both were done on the first try, in about 3 h each.',
        short: '2 like it, both on the first try, 3 h each',
      },
      others: [{ id: world.manager.id, openPoints: 0, issues: [three.key] }],
      open: [{ key: open.key, status: { name: 'To do' }, assignee: null }],
      points: { points: 3 },
      mistakes: [],
    });
    expect(answer.person!.issues.sort()).toEqual([one.key, two.key].sort());
    expect(answer.points!.from.sort()).toEqual([one.key, two.key].sort());
    expect(answer.alike.find((issue) => issue.key === one.key)).toEqual({
      key: one.key,
      type: 'task',
      title: 'Sort by the earliest date for refunds',
      tries: 'First try',
      fixed: 0,
      minutes: 120,
      points: 3,
    });
  });

  it('says that there is little to go on under three, and never without it for one', async () => {
    await finish('Sort by the earliest date for refunds', world.developer);
    expect(await ask(likeIt)).toMatchObject({ little: true, person: { name: 'Developer' } });
    await finish('Sort by the earliest date for invoices', world.developer);
    expect(await ask(likeIt)).toMatchObject({ little: true });
    await finish('Sort by the earliest date for delivery fees', world.developer);
    expect(await ask(likeIt)).toMatchObject({ little: false });
  });

  it('is empty when nothing is like it', async () => {
    await finish('Hide most of a phone number', world.developer);
    expect(await ask(likeIt)).toEqual({
      finished: 1,
      little: true,
      person: null,
      others: [],
      alike: [],
      open: [],
      points: null,
      mistakes: [],
    });
  });

  it('for an issue that exists leaves out the issue itself, its parent and its subtasks', async () => {
    const issue = await create('Sort by the earliest date for the basket');
    const subtask = await create('Sort by the earliest date for the basket too', {
      type: 'subtask',
      parent: issue.key,
    });
    const other = await create('Sort by the earliest date for the basket again');
    expect((await ask({ issue: issue.key })).open.map((one) => one.key)).toEqual([other.key]);
    expect((await ask({ issue: subtask.key })).open.map((one) => one.key)).toEqual([other.key]);
  });

  it('leaves out archived issues, epics, and subtasks unless it is for one', async () => {
    const archived = await finish('Sort by the earliest date for refunds', world.developer);
    await world.manager.post(`${world.base}/issues/${archived.key}/archive`).expect(200);
    await create('Sort by the earliest date', { type: 'epic' });
    const parent = await create('Tidy the shop');
    const subtask = await finish('Sort by the earliest date in the shop', world.developer, {
      type: 'subtask',
      parent: parent.key,
    });
    expect(await ask(likeIt)).toMatchObject({ finished: 0, alike: [], open: [] });
    const { alike } = await ask({ ...likeIt, type: 'subtask', parent: parent.key });
    expect(alike.map((one) => one.key)).toEqual([subtask.key]);
  });

  it('gives at most 5 finished and 3 open ones, with those of its epic and labels first', async () => {
    const epic = await create('Payments', { type: 'epic' });
    for (let n = 0; n < 6; n += 1) await finish(`Sort by the earliest date ${n}`, world.developer);
    const related = await finish('Sort by the earliest date 9', world.developer, {
      parent: epic.key,
      labels: ['Orders'],
    });
    for (let n = 0; n < 5; n += 1) await create(`Sort by the earliest date, part ${n}`);
    const answer = await ask({
      title: 'Sort by the earliest date',
      type: 'task',
      parent: epic.key,
      labels: ['orders'],
    });
    expect(answer.alike).toHaveLength(5);
    expect(answer.alike[0]!.key).toBe(related.key);
    expect(answer.open).toHaveLength(3);
  });

  it('of equally alike ones, prefers those finished last', async () => {
    const made: Made[] = [];
    for (let n = 0; n < 6; n += 1) made.push(await finish(likeIt.title, world.developer));
    // The first is the latest, past the year in which seconds outgrow 32 bits. The last is the oldest.
    for (const [index, { key }] of made.entries()) {
      await asOwner(
        `update issues set completed_at = make_date($1, 1, 1) where workspace_id = $2 and number = $3`,
        [2040 - index * 4, world.workspaceId, Number(key.split('-')[1])],
      );
    }
    const { alike } = await ask(likeIt);
    expect(alike.map((one) => one.key)).toEqual(made.slice(0, 5).map((one) => one.key));
  });

  it.each([
    ['an epic', { title: 'Payments', type: 'epic' }],
    ['no title', { title: ' ', type: 'task' }],
    ['an issue and a title', { issue: 'MED-1', title: 'A', type: 'task' }],
  ])('is refused for %s', async (_what, body) => {
    await world.manager.post(`${world.base}/projects/MED/suggestions`, body).expect(400);
  });

  it("isn't given for an issue of another project, or in it", async () => {
    await world.admin.post(`${world.base}/projects`, { key: 'RID', name: 'Rider' }).expect(201);
    const { body } = await world.admin
      .post(`${world.base}/issues`, { project: 'RID', type: 'task', title: likeIt.title })
      .expect(201);
    const { key } = body as Made;
    for (const person of [world.developer, world.admin]) {
      await person.post(`${world.base}/projects/MED/suggestions`, { issue: key }).expect(404);
    }
    expect((await ask(likeIt, world.admin)).open).toEqual([]);
  });
});

describe('who can be suggested', () => {
  const people = async () => {
    const { person, others } = await ask(likeIt);
    return [person, ...others].flatMap((one) => one?.name ?? []).sort();
  };
  it('is only someone active in the project who may change issues', async () => {
    const [viewer, left, gone] = await Promise.all(['Watcher', 'Left', 'Gone'].map(createPerson));
    for (const person of [viewer!, left!, gone!]) {
      await addToWorkspace(world.workspaceId, person, 'member');
      await world.manager
        .put(`${world.base}/projects/MED/members/${person.id}`, { role: 'developer' })
        .expect(200);
    }
    for (const [index, person] of [viewer!, left!, gone!, world.developer].entries()) {
      await finish(`Sort by the earliest date ${index}`, person);
    }
    expect(await people()).toHaveLength(3);
    await world.manager
      .put(`${world.base}/projects/MED/members/${viewer!.id}`, { role: 'viewer' })
      .expect(200);
    await world.manager.delete(`${world.base}/projects/MED/members/${left!.id}`).expect(204);
    await world.admin.patch(`${world.base}/members/${gone!.id}`, { active: false }).expect(200);
    expect(await people()).toEqual(['Developer']);
    // What they finished still says something about the issue.
    expect((await ask(likeIt)).alike).toHaveLength(4);
  });
});

describe('hours', () => {
  let issue: Made;
  beforeEach(async () => {
    issue = await finish('Sort by the earliest date for refunds', world.developer);
    await log(issue, world.developer, 120);
  });
  const hoursFor = async (by: Person) => {
    const answer = await ask(likeIt, by);
    return { minutes: answer.alike[0]!.minutes, said: JSON.stringify(answer).includes('2 h') };
  };

  it('of a project with private time are only for project managers and admins', async () => {
    expect(await hoursFor(world.manager)).toEqual({ minutes: 120, said: true });
    expect(await hoursFor(world.admin)).toEqual({ minutes: 120, said: true });
    // Not even their own, so that nobody can tell the two cases apart.
    expect(await hoursFor(world.developer)).toEqual({ minutes: null, said: false });
  });

  it("don't decide what a developer is told, when they may not see them", async () => {
    const slow = await finish('Sort by the earliest date for invoices', world.manager);
    await log(slow, world.manager, 600);
    await asOwner('update issues set estimate_minutes = 120 where workspace_id = $1', [
      world.workspaceId,
    ]);
    // With fewer open points, the manager comes first unless the hours count.
    await create('Something else', { assigneeId: world.developer.id, points: 5 });
    expect((await ask(likeIt, world.manager)).person!.name).toBe('Developer');
    expect((await ask(likeIt, world.developer)).person!.name).toBe('Manager');
  });

  it('are shown once the project shares time, but not what was logged before', async () => {
    await world.manager.patch(`${world.base}/projects/MED`, { timeShared: true }).expect(200);
    const other = await createPerson('Other');
    await addToWorkspace(world.workspaceId, other, 'member');
    await world.manager
      .put(`${world.base}/projects/MED/members/${other.id}`, { role: 'developer' })
      .expect(200);
    expect(await hoursFor(other)).toEqual({ minutes: null, said: false });
    const later = await finish('Sort by the earliest date for invoices', world.developer);
    await log(later, world.developer, 60);
    const { alike } = await ask(likeIt, other);
    expect(Object.fromEntries(alike.map((one) => [one.key, one.minutes]))).toEqual({
      [issue.key]: null,
      [later.key]: 60,
    });
  });

  it('include the subtasks, and not what was removed', async () => {
    const subtask = await create('Write the tests', { type: 'subtask', parent: issue.key });
    await log(subtask, world.manager, 30);
    const { body } = await log(issue, world.developer, 45);
    await world.developer.delete(`${world.base}/time/${body.entry.id}`).expect(204);
    expect((await ask(likeIt)).alike[0]!.minutes).toBe(150);
  });
});

describe('with pull requests', () => {
  let github: FakeGithub;
  beforeAll(async () => {
    github = await fakeGithub();
  });
  afterAll(() => github.stop());

  it('tells the tries and quotes what went wrong, as for SIM-7', async () => {
    const { installation, repository } = await useRepository(github, world);
    const issue = await finish('Sort by the earliest date for delivery fees', world.developer);
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const commits = [
      newCommit('Sort by the earliest date', undefined, ago(30)),
      newCommit('Fix the mistake', undefined, ago(10)),
    ];
    const ended = (conclusion: string, at: string) => [
      { status: 'completed', conclusion, completed_at: at },
    ];
    github.runs.set(commits[0]!.sha, ended('failure', ago(25)));
    github.runs.set(commits[1]!.sha, ended('success', ago(5)));
    const pull = github.open(repository, {
      title: issue.key,
      state: 'closed',
      merged: true,
      commits,
    });
    await github.announcePull(installation, repository, pull);
    await runJobs(world);
    // Kaj first saw it with two commits, so it reads how the first one did in its hourly work.
    // Planning is for every workspace, and would take what github-tries.test.ts counts at that moment.
    await withWorkspace({ workspaceId: world.workspaceId, userId: null }, (tx) =>
      addJobOnce(tx, world.workspaceId, triesJob, {
        repository: repository.id,
        number: pull.number,
      }),
    );
    await runJobs(world);
    await world.developer
      .post(`${world.base}/issues/${issue.key}/comments`, {
        body: 'The tests found a mistake. I am on it.',
      })
      .expect(201);
    await asOwner(
      `update comments set created_at = now() - interval '20 minutes' where workspace_id = $1`,
      [world.workspaceId],
    );
    expect(await ask(likeIt, world.developer)).toMatchObject({
      person: {
        reason:
          'Finished the only issue like this one. It needed a second try, because the tests found a mistake.',
      },
      alike: [{ key: issue.key, tries: 'Fixed once', fixed: 1 }],
      mistakes: [
        {
          issue: { key: issue.key, title: 'Sort by the earliest date for delivery fees' },
          text: 'The tests found a mistake. I am on it.',
          from: 'comment',
        },
      ],
    });
  });
});

describe('for a whole list', () => {
  it('suggests someone for each open issue that nobody has, in order', async () => {
    await finish('Sort by the earliest date for refunds', world.developer);
    const sorted = await create('Sort by the earliest date for the basket', { points: 3 });
    const alone = await create('Hide most of a phone number');
    await create('Sort by the earliest date, taken', { assigneeId: world.manager.id });
    await create('Payments', { type: 'epic' });
    await create('A part', { type: 'subtask', parent: alone.key });
    const answer = await askList();
    expect(answer.total).toBe(2);
    expect(answer.issues).toMatchObject([
      {
        key: sorted.key,
        points: 3,
        little: true,
        suggested: { name: 'Developer', reason: '1 like it, first try' },
      },
      { key: alone.key, suggested: null, little: true },
    ]);
    expect(answer.people).toEqual([
      { id: world.developer.id, name: 'Developer', openPoints: 0 },
      { id: world.manager.id, name: 'Manager', openPoints: 0 },
    ]);
  });

  it("doesn't give everything to one person when others are as good", async () => {
    await finish('Sort by the earliest date for refunds', world.developer);
    await finish('Sort by the earliest date for invoices', world.manager);
    for (const place of ['basket', 'pharmacy', 'rider']) {
      await create(`Sort by the earliest date for the ${place}`, { points: 5 });
    }
    const names = (await askList()).issues.map((issue) => issue.suggested!.name);
    expect(names).toEqual(['Developer', 'Manager', 'Developer']);
  });

  it('is about one sprint, or the backlog', async () => {
    const { body } = await world.manager
      .post(`${world.base}/projects/MED/sprints`, { name: 'Sprint 1', endsOn: '2099-01-01' })
      .expect(201);
    const planned = await create('In the sprint', { sprintId: body.id });
    const waiting = await create('In the backlog');
    expect((await askList(body.id)).issues.map((issue) => issue.key)).toEqual([planned.key]);
    expect((await askList()).issues.map((issue) => issue.key)).toEqual([waiting.key]);
    const other = await createWorld();
    await other.manager
      .post(`${other.base}/projects/MED/suggestions/backlog`, { sprintId: body.id })
      .expect(404);
    // Nor through another project of the same workspace.
    await world.admin.post(`${world.base}/projects`, { key: 'RID', name: 'Rider' }).expect(201);
    await world.admin
      .post(`${world.base}/projects/RID/suggestions/backlog`, { sprintId: body.id })
      .expect(404);
  });
});

describe('with 10,000 issues in a project', () => {
  it('answers 95% of the time within 100 ms', async () => {
    const words =
      'sort list page date basket refund order invoice rider pharmacy total line stock price count show hide split warn send'.split(
        ' ',
      );
    const bangla = 'ওষুধ দাম অর্ডার পাতা ফেরত টাকা ঠিকানা রাইডার'.split(' ');
    const ranks = generateNKeysBetween(null, null, 10_000);
    const titles = ranks.map((_, n) =>
      [3, 7, 11, 13, 17]
        .map((step) => (n % 10 === 0 ? bangla[(n * step) % 8] : words[(n * step + step) % 20]))
        .concat(['for', 'the', `part${n % 400}`])
        .join(' '),
    );
    await asOwner(
      `insert into issues (workspace_id, project_id, number, type, title, status_id, rank,
         assignee_id, reporter_id, completed_at)
       select $1, $2, n, 'task', ($4::text[])[n], s.id, ($5::text[])[n], $3, $3,
         case when n % 3 > 0 then now() end
       from generate_series(1, 10000) n
       join lateral (select id from statuses where project_id = $2
         and category = case when n % 3 > 0 then 'done' else 'todo' end
         order by position limit 1) s on true`,
      [world.workspaceId, world.projectId, world.developer.id, titles, ranks],
    );
    await asOwner('analyze issues');
    const times: number[] = [];
    for (let round = 0; round < 60; round += 1) {
      const title = titles[(round * 617) % titles.length]!;
      const started = performance.now();
      const answer = await ask({ title, type: 'task' }, world.developer);
      times.push(performance.now() - started);
      expect(answer.alike).toHaveLength(5);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.ceil(times.length * 0.95) - 1], `middle ${times[30]}`).toBeLessThan(100);
  }, 60_000);
});
