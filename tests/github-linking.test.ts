import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { z } from 'zod';
import type { issue, issueActivity } from '../src/contract/index.js';
import { routes } from '../src/http/routes.js';
import { refreshPullRequest } from '../src/services/github/pull-requests.js';
import { readAddress } from '../src/services/github/linking.js';
import { claudeOf } from './helpers/claude.js';
import {
  connectGithub,
  fakeGithub,
  newCommit,
  runJobs,
  useRepository,
  type FakeGithub,
  type FakePull,
  type Repository,
} from './helpers/github.js';
import { newRule } from './route-cases.js';
import { asOwner, createWorld, type Person, type World } from './helpers/world.js';

/* Links made by hand, who may see pull requests, and what happens when a repository goes. */

let github: FakeGithub;
let world: World;
let installation: number;
let repository: Repository;
let repositoryId: string;
beforeAll(async () => {
  github = await fakeGithub();
});
afterAll(() => github.stop());
beforeEach(async () => {
  world = await createWorld();
  ({ installation, repository, repositoryId } = await useRepository(github, world));
  await runJobs(world);
});
afterEach(() => {
  github.trouble.answer = null;
  github.trouble.hold = null;
});

const newIssue = async (project = 'MED') => {
  const { body } = await world.admin
    .post(`${world.base}/issues`, { project, type: 'task', title: 'A task' })
    .expect(201);
  return (body as { key: string }).key;
};
const pullsOf = async (key: string, as: Person = world.developer) => {
  const { body } = await as.get(`${world.base}/issues/${key}`).expect(200);
  return (body as z.infer<typeof issue>).pullRequests;
};
const announce = async (pull: FakePull) => {
  await github.announcePull(installation, repository, pull);
  await runJobs(world);
};
const link = (key: string, url: string, as: Person = world.developer) =>
  as.post(`${world.base}/issues/${key}/pull-requests`, { url });
const linkPull = (key: string, pull: FakePull) => link(key, github.addressOf(repository, pull));
const unlink = (key: string, id: string, as: Person = world.developer) =>
  as.delete(`${world.base}/issues/${key}/pull-requests/${id}`);
const historyOf = async (key: string) => {
  const { body } = await world.developer
    .get(`${world.base}/issues/${key}/activity?show=history`)
    .expect(200);
  return (body as z.infer<typeof issueActivity>).entries
    .flatMap((entry) => (entry.kind === 'change' ? [entry] : []))
    .filter((entry) => entry.action.startsWith('development.'))
    .map((entry) => [entry.action.slice(12), entry.by.name, entry.throughGithub])
    .reverse();
};
const use = (repositories: string[], project = 'MED') =>
  world.admin.put(`${world.base}/projects/${project}/repositories`, { repositories }).expect(204);

describe('the address of a pull request', () => {
  const base = 'https://github.com';
  it.each([
    'https://github.com/Shebok-Health/web-shop/pull/341',
    'https://github.com/shebok-health/web-shop/pull/341/files?w=1#diff',
    'https://github.com/shebok-health/web-shop/pull/341/',
  ])('is read from %s', (text) => {
    expect(readAddress(text, base)).toEqual({ repository: 'shebok-health/web-shop', number: 341 });
  });
  it.each([
    'web-shop#341',
    'https://github.com/shebok-health/web-shop',
    'https://github.com/shebok-health/web-shop/issues/341',
    'https://github.com/shebok-health/web-shop/pull/341x',
    'https://github.com/shebok-health/web-shop/pull/0',
    'https://github.com.evil.example/shebok-health/web-shop/pull/341',
    'https://evil.example/https://github.com/shebok-health/web-shop/pull/341',
    'javascript:alert(1)',
  ])('is not found in %s', (text) => {
    expect(readAddress(text, base)).toBeNull();
  });
});

describe('linking by hand', () => {
  it('works for a pull request that names no issue, and stays when it changes', async () => {
    const key = await newIssue();
    const pull = github.open(repository, { commits: [newCommit('By hand')] });
    const { body } = await linkPull(key, pull).expect(201);
    expect((body as z.infer<typeof issue>).pullRequests).toMatchObject([
      { number: pull.number, commits: [{ message: 'By hand' }] },
    ]);
    github.change(pull, { title: 'Something else', state: 'closed', merged: true });
    await announce(pull);
    expect(await pullsOf(key)).toMatchObject([{ title: 'Something else', state: 'merged' }]);
    expect(await historyOf(key)).toEqual([
      ['linked', 'Developer', false],
      ['merged', 'Admin', true],
    ]);
  });

  it('does nothing the second time', async () => {
    const key = await newIssue();
    const pull = github.open(repository);
    await linkPull(key, pull).expect(201);
    await linkPull(key, pull).expect(201);
    expect(await historyOf(key)).toHaveLength(1);
  });

  it('keeps a link that came from a key when the key is edited out', async () => {
    const key = await newIssue();
    const pull = github.open(repository, { title: key });
    await announce(pull);
    await linkPull(key, pull).expect(201);
    github.change(pull, { title: 'No key' });
    await announce(pull);
    expect(await pullsOf(key)).toHaveLength(1);
    expect(await historyOf(key)).toHaveLength(1);
  });

  it("removes a link for good, though the key is there, until it's linked by hand", async () => {
    const key = await newIssue();
    const pull = github.open(repository, { title: key });
    await announce(pull);
    const [shown] = (await pullsOf(key))!;
    await unlink(key, shown!.id).expect(204);
    await unlink(key, shown!.id).expect(404);
    github.change(pull, { body: `Really for ${key}`, state: 'closed', merged: true });
    await announce(pull);
    expect(await pullsOf(key)).toEqual([]);
    await linkPull(key, pull).expect(201);
    expect(await pullsOf(key)).toHaveLength(1);
    // Nothing about the merge, because it wasn't linked then.
    expect((await historyOf(key)).map(([action]) => action)).toEqual([
      'linked',
      'unlinked',
      'linked',
    ]);
  });

  it('refuses what is not a pull request that this project may read', async () => {
    const key = await newIssue();
    const refused = async (url: string) =>
      ((await link(key, url).expect(400)).body as { error: { message: string } }).error.message;
    expect(await refused('MED-1')).toMatch(/^Paste the address of a pull request/);
    expect(await refused(`${github.addressOf(repository, github.open(repository))}999`)).toBe(
      'There is no such pull request on GitHub.',
    );
    // One that Kaj reads for another project, and one that nobody has. Both get the same answer.
    await world.admin.post(`${world.base}/projects`, { key: 'RID', name: 'Rider' }).expect(201);
    const second = github.installations.get(installation)!.repositories[1]!;
    const { body } = await world.admin.get(`${world.base}/github`).expect(200);
    const all = (body as { repositories: { id: string; name: string }[] }).repositories;
    await use([all.find((one) => one.name === second.full_name)!.id], 'RID');
    const there = github.addressOf(second, github.open(second));
    const theirs = await refused(there);
    expect(await refused(`${there}999`)).toBe(theirs);
    const nobodys = await refused(`${process.env.GITHUB_URL}/some/thing/pull/1`);
    expect(theirs).toMatch(/^Kaj doesn't read that repository for MED\./);
    expect(nobodys).toBe(theirs);
  });

  it('refuses an archived issue, and says when GitHub is away', async () => {
    const key = await newIssue();
    const pull = github.open(repository);
    github.trouble.answer = { status: 502 };
    await linkPull(key, pull).expect(503);
    github.trouble.answer = null;
    await linkPull(key, pull).expect(201);
    const [shown] = (await pullsOf(key))!;
    await world.developer.post(`${world.base}/issues/${key}/archive`).expect(200);
    await linkPull(key, pull).expect(409);
    await unlink(key, shown!.id).expect(409);
  });

  it('allows 10 issues for each pull request', async () => {
    const keys: string[] = [];
    for (let n = 0; n < 11; n += 1) keys.push(await newIssue());
    const pull = github.open(repository, { title: keys.slice(0, 9).join(' ') });
    await announce(pull);
    await linkPull(keys[9]!, pull).expect(201);
    const { body } = await linkPull(keys[10]!, pull).expect(409);
    expect((body as { error: { code: string } }).error.code).toBe('too_many_issues');
    // One that was removed by hand leaves its place to the next.
    await unlink(keys[0]!, (await pullsOf(keys[0]!))![0]!.id).expect(204);
    github.change(pull, { title: `${keys.slice(0, 9).join(' ')} ${keys[10]}` });
    await announce(pull);
    expect(await pullsOf(keys[0]!)).toEqual([]);
    expect(await pullsOf(keys[10]!)).toHaveLength(1);
  });

  it("can't use a pull request's id on an issue that isn't linked, or in another project", async () => {
    const [key, other] = [await newIssue(), await newIssue()];
    const pull = github.open(repository, { title: key });
    await announce(pull);
    const [shown] = (await pullsOf(key))!;
    await unlink(other, shown!.id).expect(404);
    await world.admin.post(`${world.base}/projects`, { key: 'RID', name: 'Rider' }).expect(201);
    await unlink(await newIssue('RID'), shown!.id, world.admin).expect(404);
    expect(await pullsOf(key)).toHaveLength(1);
  });

  it('never waits in a circle with a message about the same pull request', async () => {
    const key = await newIssue();
    const pull = github.open(repository, { title: key });
    await announce(pull);
    const [shown] = (await pullsOf(key))!;
    github.change(pull, { state: 'closed', merged: true });
    // Someone else has the pull request, until both are waiting.
    const holder = new pg.Client({ connectionString: inject('db').owner });
    await holder.connect();
    try {
      await holder.query('begin');
      await holder.query('select 1 from pull_requests where id = $1 for update', [shown!.id]);
      const { rows } = await holder.query<{ pid: number }>('select pg_backend_pid() as pid');
      const reading = refreshPullRequest(
        { id: crypto.randomUUID(), workspaceId: world.workspaceId },
        { repository: repository.id, number: pull.number },
      );
      const waiting = () =>
        asOwner('select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))', [
          rows[0]!.pid,
        ]);
      await expect.poll(waiting).toHaveLength(1);
      const unlinking = unlink(key, shown!.id).then((response) => response.status);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await holder.query('commit');
      await expect(reading).resolves.toBeUndefined();
      expect(await unlinking).toBe(204);
    } finally {
      await holder.end();
    }
    expect((await historyOf(key)).map(([action]) => action)).toEqual([
      'linked',
      'merged',
      'unlinked',
    ]);
  });

  it('gives the same result however many messages and people come at once', async () => {
    await world.admin.post(`${world.base}/projects`, { key: 'RID', name: 'Rider' }).expect(201);
    await use([repositoryId], 'RID');
    const [ours, theirs] = [await newIssue(), await newIssue('RID')];
    const pulls = Array.from({ length: 4 }, () =>
      github.open(repository, { title: `${theirs} ${ours}` }),
    );
    const read = (pull: FakePull) =>
      refreshPullRequest(
        { id: crypto.randomUUID(), workspaceId: world.workspaceId },
        { repository: repository.id, number: pull.number },
      );
    for (let round = 0; round < 5; round += 1) {
      for (const pull of pulls) {
        // So that every message writes history, for both projects.
        github.change(pull, { state: round % 2 ? 'open' : 'closed' });
      }
      const answers = await Promise.all(
        pulls.flatMap((pull) => [
          read(pull).then(() => 201),
          link(ours, github.addressOf(repository, pull), world.admin).then((r) => r.status),
          link(theirs, github.addressOf(repository, pull), world.admin).then((r) => r.status),
          world.admin
            .patch(`${world.base}/issues/${ours}`, { title: `Round ${round}`, version: 1 })
            .then((r) => (r.status === 409 || r.status === 200 ? 201 : r.status)),
        ]),
      );
      expect(new Set(answers)).toEqual(new Set([201]));
    }
    expect(await pullsOf(ours)).toHaveLength(4);
  });
});

describe('a repository that goes', () => {
  let key: string;
  beforeEach(async () => {
    key = await newIssue();
    await announce(github.open(repository, { title: key }));
  });

  it('from the project hides its pull requests, until it is chosen again', async () => {
    await use([]);
    expect(await pullsOf(key)).toBeUndefined();
    await use([repositoryId]);
    expect(await pullsOf(key)).toHaveLength(1);
  });

  it('leaves an issue without any as if there were no GitHub', async () => {
    const other = await newIssue();
    expect(await pullsOf(other)).toEqual([]);
    const { body } = await world.admin.get(`${world.base}/github`).expect(200);
    const [account] = (body as { accounts: { id: string }[] }).accounts;
    await world.admin.delete(`${world.base}/github/${account!.id}`).expect(204);
    expect(await pullsOf(other)).toBeUndefined();
    expect(await pullsOf(key)).toHaveLength(1);
  });

  it('with its account leaves them, no longer updated, and connecting again updates them', async () => {
    const { body } = await world.admin.get(`${world.base}/github`).expect(200);
    const [account] = (body as { accounts: { id: string }[] }).accounts;
    await world.admin.delete(`${world.base}/github/${account!.id}`).expect(204);
    expect(await pullsOf(key)).toMatchObject([{ state: 'open', updating: false }]);
    // An admin who chooses other repositories meanwhile doesn't lose the ones they can't see.
    await use([]);
    const again = await connectGithub(github, world, { repositories: [repository] });
    installation = again.installation;
    await runJobs(world);
    expect(await pullsOf(key)).toMatchObject([{ state: 'open', updating: true }]);
  });
});

describe('who may see pull requests', () => {
  const secret = 'Quetzal';
  let key: string;
  let ruleId: string;
  beforeEach(async () => {
    key = await newIssue();
    const pull = github.open(repository, {
      title: `${key} ${secret} title`,
      branch: `${secret}-branch`,
      commits: [newCommit(`${secret} commit`)],
    });
    await announce(pull);
    github.change(pull, { state: 'closed', merged: true });
    await announce(pull);
    const by = github.open(repository, { title: `${secret} by hand` });
    await linkPull(key, by).expect(201);
    ruleId = (await newRule(world)).id;
  });

  /** The answers of every route that reads, in this project and issue. */
  const readEverything = async (person: Person) => {
    const answers = new Map<string, { status: number; text: string }>();
    for (const route of routes) {
      if (route.method !== 'get' || route.access.kind !== 'workspace') continue;
      const path = route.path
        .replace('/api/v1/w/:workspace', world.base)
        .replace('/projects/:key', '/projects/MED')
        .replace('/issues/:key', `/issues/${key}`)
        .replace(':sprint', 'current')
        .replace('/rules/:id', `/rules/${ruleId}`)
        // Somebody else's, which looks missing to everyone.
        .replace('/project-imports/:id', `/project-imports/${ruleId}`)
        .replace('/project-drafts/:id', `/project-drafts/${ruleId}`)
        .replace('/attachments/:id', `/attachments/${ruleId}`);
      expect(path).not.toContain(':');
      const days = { from: '2026-12-01', to: '2026-12-31' };
      const query = /time\.csv/.test(path) ? `?${new URLSearchParams(days).toString()}` : '';
      const { status, text } = await person.get(path + query);
      answers.set(route.path.replace('/api/v1/w/:workspace', ''), { status, text });
    }
    return answers;
  };
  const trace = new RegExp(`${secret}|pull.?request|development|github|web-shop|"commits?"`, 'i');

  it('are developers and project managers, on every route', async () => {
    for (const person of [world.developer, world.manager, world.admin]) {
      const answers = await readEverything(person);
      const showing = [...answers].filter(([, { text }]) => text.includes(secret));
      expect(showing.map(([path]) => path).sort()).toEqual([
        '/issues/:key',
        '/issues/:key/activity',
        '/projects/:key/activity',
      ]);
      expect(answers.get('/projects/:key/board')!.text).toContain('"pullRequests":{"total":2');
    }
  });

  it('are not viewers, who find no trace on any route', async () => {
    const answers = await readEverything(world.viewer);
    expect(answers.size).toBeGreaterThan(18);
    expect([...answers].filter(([, { status }]) => status >= 500)).toEqual([]);
    for (const [path, { text, status }] of answers) {
      // A refusal names the permission that is missing, which is the same with and without GitHub.
      // Every change says whether it came from GitHub, and these say no.
      const said = text.replaceAll('"throughGithub":false', '');
      if (status !== 403) expect(said, path).not.toMatch(trace);
    }
    const filtered = await world.viewer
      .get(`${world.base}/projects/MED/activity?by=github`)
      .expect(200);
    expect(filtered.body).toMatchObject({ changes: [] });
    const { body } = await world.viewer.get(`${world.base}/issues/${key}`).expect(200);
    expect(body).not.toHaveProperty('pullRequests');
    await link(key, 'x', world.viewer).expect(403);
  });

  it('are not viewers, who find no trace through Claude', async () => {
    const claude = await claudeOf(world.viewer, world);
    const answers = {
      issue: await claude.ok('get_issue', { key, include_history: true }),
      activity: await claude.ok('list_activity', { project: 'MED' }),
      github: await claude.ok('list_activity', { via: 'github' }),
      search: await claude.ok('search_issues', { query: secret }),
      project: await claude.ok('get_project', { project: 'MED' }),
      workspace: await claude.ok('get_workspace'),
      sprints: await claude.ok('list_sprints', { project: 'MED' }),
    };
    for (const [name, { notice: _notice, ...answer }] of Object.entries(answers)) {
      expect(JSON.stringify(answer), name).not.toMatch(trace);
    }
    expect(answers.github.changes).toEqual([]);
  });

  it('includes Claude for a developer, who learns what is merged and who did what', async () => {
    const claude = await claudeOf(world.developer, world);
    const found = await claude.ok('get_issue', { key, include_history: true });
    expect(found.pull_requests).toMatchObject([
      { title: `${secret} by hand`, state: 'open', commit_count: 1 },
      {
        repository: repository.full_name,
        state: 'merged',
        latest_commits: [{ message: `${secret} commit`, by: 'Priya Sen' }],
      },
    ]);
    const github = 'GitHub, connected by Admin';
    const said = (via?: string) =>
      claude
        .ok('list_activity', { issue: key, ...(via ? { via } : {}) })
        .then((answer) =>
          (answer.changes as { by: string; action: string }[])
            .filter((change) => change.action.startsWith('development.'))
            .map((change) => [change.action.slice(12), change.by]),
        );
    expect(await said('github')).toEqual([
      ['merged', github],
      ['linked', github],
    ]);
    expect(await said('web')).toEqual([['linked', 'Developer']]);
    expect(await said('claude')).toEqual([]);
    expect(found.history[0]).toMatchObject({
      by: 'Developer',
      new: `${repository.full_name} #2 ${secret} by hand`,
    });
  });

  it('tells Claude in plain words how a review stands, and when Kaj stopped updating', async () => {
    const said = async () => {
      const claude = await claudeOf(world.developer, world);
      const { pull_requests } = await claude.ok('get_issue', { key });
      return Object.fromEntries(
        (pull_requests as { title: string; review: string; no_longer_updated?: true }[]).map(
          (pull) => [pull.title, [pull.review, pull.no_longer_updated]],
        ),
      );
    };
    key = await newIssue();
    const reviewed = { login: 'nadia-r', state: 'CHANGES_REQUESTED' };
    for (const fields of [
      { title: 'None' },
      { title: 'Asked', reviewers: ['nadia-r'] },
      { title: 'Approved', reviews: [{ ...reviewed, state: 'APPROVED' }] },
      { title: 'Changes', reviews: [reviewed] },
    ]) {
      await linkPull(key, github.open(repository, fields)).expect(201);
    }
    expect(await said()).toEqual({
      None: ['none', undefined],
      Asked: ['still_needed', undefined],
      Approved: ['approved', undefined],
      Changes: ['changes_requested', undefined],
    });
    const { body } = await world.admin.get(`${world.base}/github`).expect(200);
    const [account] = (body as { accounts: { id: string }[] }).accounts;
    await world.admin.delete(`${world.base}/github/${account!.id}`).expect(204);
    expect((await said()).Asked).toEqual(['still_needed', true]);
  });

  it('gives Claude the latest 10 commits of many', async () => {
    const commits = Array.from({ length: 14 }, (_, n) => newCommit(`Commit ${n + 1}`));
    const pull = github.open(repository, { commits });
    await linkPull(key, pull).expect(201);
    const claude = await claudeOf(world.developer, world);
    const { pull_requests } = await claude.ok('get_issue', { key });
    const shown = pull_requests.find((one: { number: number }) => one.number === pull.number);
    expect(shown.commit_count).toBe(14);
    expect(shown.latest_commits.map((one: { message: string }) => one.message)).toEqual(
      Array.from({ length: 10 }, (_, n) => `Commit ${14 - n}`),
    );
  });

  it("doesn't count what happens on GitHub as someone changing the issue", async () => {
    const { body } = await world.viewer.get(`${world.base}/issues/${key}`).expect(200);
    const seen = await world.developer.get(`${world.base}/issues/${key}`).expect(200);
    for (const { lastChange, createdAt } of [body, seen.body] as z.infer<typeof issue>[]) {
      expect(lastChange.at).toBe(createdAt);
    }
    const people = await world.developer
      .get(`${world.base}/projects/MED/activity?by=people`)
      .expect(200);
    const { changes } = people.body as { changes: { throughGithub: boolean; action: string }[] };
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.some((change) => change.throughGithub)).toBe(false);
    const [mine] = await asOwner<{ n: string }>(
      `select count(*) n from activity where workspace_id = $1 and github_installation_id is not null
         and action like 'development.%'`,
      [world.workspaceId],
    );
    expect(Number(mine!.n)).toBe(2);
  });
});
