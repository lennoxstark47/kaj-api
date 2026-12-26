import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { issue, ruleList, ruleRuns } from '../src/contract/index.js';
import { refreshChecks } from '../src/services/github/pull-requests.js';
import {
  fakeGithub,
  newCommit,
  runJobs,
  useRepository,
  waitingJobs,
  type FakeGithub,
  type FakePull,
  type Repository,
} from './helpers/github.js';
import { createWorld, type World } from './helpers/world.js';

/* Rules that start from pull requests and their checks, against a stand-in for GitHub. */

let github: FakeGithub;
let world: World;
let installation: number;
let repository: Repository;
let statuses: { id: string; name: string }[];
beforeAll(async () => {
  github = await fakeGithub();
});
afterAll(() => github.stop());
beforeEach(async () => {
  world = await createWorld();
  ({ installation, repository } = await useRepository(github, world));
  await runJobs(world);
  const { body } = await world.manager.get(`${world.base}/projects/MED/rules`).expect(200);
  statuses = (body as z.infer<typeof ruleList>).choices.statuses;
});

const to = (name: string) => ({
  kind: 'status',
  statusId: statuses.find((status) => status.name === name)!.id,
});
const rule = async (trigger: object, actions: object[], fields: object = {}) =>
  (
    (
      await world.manager
        .post(`${world.base}/projects/MED/rules`, {
          name: 'A rule',
          trigger,
          actions,
          enabled: true,
          ...fields,
        })
        .expect(201)
    ).body as { id: string }
  ).id;
const opened = (branch?: string) => rule({ kind: 'pull_opened', branch }, [to('In progress')]);
const merged = (fields: object = {}) => rule({ kind: 'pull_merged', ...fields }, [to('Done')]);
const add = async (project = 'MED') =>
  (
    (
      await world.manager
        .post(`${world.base}/issues`, { project, type: 'task', title: 'A task' })
        .expect(201)
    ).body as { key: string }
  ).key;
const statusOf = async (key: string) =>
  (
    (await world.manager.get(`${world.base}/issues/${key}`).expect(200)).body as z.infer<
      typeof issue
    >
  ).status.name;
const runs = async (id: string) =>
  (
    (await world.manager.get(`${world.base}/rules/${id}/runs`).expect(200)).body as z.infer<
      typeof ruleRuns
    >
  ).runs.map((run) => [run.startedBy, run.result, run.details]);

/** Opened now, so after the rule was turned on. */
const open = (fields: Partial<FakePull>) => {
  const now = new Date();
  return github.open(repository, { opened: now, updated: now, ...fields });
};
const announce = async (...pulls: FakePull[]) => {
  for (const pull of pulls) await github.announcePull(installation, repository, pull);
  await runJobs(world);
};
const merge = (pull: FakePull) => github.change(pull, { state: 'closed', merged: true });

describe('a pull request', () => {
  it('moves its issue when it is opened, and again when it is merged', async () => {
    const [first, last] = [await opened(), await merged()];
    const key = await add();
    const pull = open({ title: `${key} Split orders` });
    await announce(pull);
    expect(await statusOf(key)).toBe('In progress');
    // Messages come more than once, and nothing happens again.
    await announce(pull, pull);
    merge(pull);
    await announce(pull, pull);
    expect(await statusOf(key)).toBe('Done');
    const name = `Pull request ${pull.number}`;
    expect(await runs(first)).toEqual([[`${name} opened`, 'done', 'Moved to In progress']]);
    expect(await runs(last)).toEqual([[`${name} merged`, 'done', 'Moved to Done']]);
  });

  it('that was opened and merged while the server was off moves it to Done', async () => {
    const [first, last] = [await opened(), await merged()];
    const key = await add();
    const pull = open({ title: key });
    merge(pull);
    await announce(pull);
    expect(await statusOf(key)).toBe('Done');
    expect(await runs(first)).toEqual([]);
    expect(await runs(last)).toMatchObject([[expect.anything(), 'done', 'Moved to Done']]);
  });

  it('that is merged before "opened" had its turn is not pulled back', async () => {
    const first = await opened();
    await merged();
    const key = await add();
    const pull = open({ title: key });
    await github.announcePull(installation, repository, pull);
    // Only GitHub's own job runs, so what it started waits.
    const { refreshPullRequest } = await import('../src/services/github/pull-requests.js');
    const work = { id: crypto.randomUUID(), workspaceId: world.workspaceId };
    const about = { repository: repository.id, number: pull.number };
    await refreshPullRequest(work, about);
    merge(pull);
    await refreshPullRequest(work, about);
    await runJobs(world);
    expect(await statusOf(key)).toBe('Done');
    expect(await runs(first)).toMatchObject([
      [expect.anything(), 'nothing', 'The pull request is no longer open'],
    ]);
  });

  it('counts only when it goes into the branch of the rule', async () => {
    const id = await merged({ branch: 'main', every: false });
    const releases = await rule({ kind: 'pull_merged', branch: 'release/*', every: false }, [
      to('In review'),
    ]);
    const key = await add();
    const pull = open({ title: key, into: 'dev' });
    await announce(pull);
    merge(pull);
    await announce(pull);
    expect(await statusOf(key)).toBe('To do');
    const release = open({ title: key, into: 'release/2026' });
    await announce(release);
    merge(release);
    await announce(release);
    expect(await statusOf(key)).toBe('In review');
    expect(await runs(id)).toEqual([]);
    expect(await runs(releases)).toHaveLength(1);
  });

  it('from a fork never starts a rule, nor holds one up', async () => {
    const ids = [
      await opened(),
      await merged({ every: false }),
      await rule({ kind: 'checks_failed' }, [to('In review')]),
    ];
    const key = await add();
    const commit = newCommit();
    github.runs.set(commit.sha, [{ status: 'completed', conclusion: 'failure' }]);
    const fork = open({ title: key, fork: 'yes', commits: [commit] });
    const gone = open({ title: key, fork: 'deleted' });
    await announce(fork, gone);
    merge(gone);
    await announce(gone);
    expect(await statusOf(key)).toBe('To do');
    for (const id of ids) expect(await runs(id)).toEqual([]);
    // The fork is still open, and an outsider can't keep the issue from being finished.
    await world.manager.delete(`${world.base}/rules/${ids[1]}`).expect(204);
    const every = await merged();
    const own = open({ title: key });
    await announce(own);
    merge(own);
    await announce(own);
    expect(await statusOf(key)).toBe('Done');
    expect((await runs(every))[0]![1]).toBe('done');
  });

  it('from before the rule was turned on starts nothing until something new happens', async () => {
    const key = await add();
    const old = github.open(repository, { title: key });
    const [first, last] = [await opened(), await merged()];
    await announce(old);
    expect(await runs(first)).toEqual([]);
    expect(await statusOf(key)).toBe('To do');
    // Merged now, though it was opened long ago.
    github.change(old, { state: 'closed', merged: true });
    old.updated = new Date();
    await announce(old);
    expect(await runs(last)).toHaveLength(1);
    // Closed and opened again counts as opened.
    const other = await add();
    const second = github.open(repository, { title: other });
    await announce(second);
    github.change(second, { state: 'closed' });
    await announce(second);
    github.change(second, { state: 'open' });
    await announce(second);
    expect(await statusOf(other)).toBe('In progress');
  });

  it('that a person links by hand starts nothing by that', async () => {
    const id = await opened();
    const key = await add();
    const pull = open({ title: 'No key' });
    const url = github.addressOf(repository, pull);
    await world.developer.post(`${world.base}/issues/${key}/pull-requests`, { url }).expect(201);
    await runJobs(world);
    expect(await runs(id)).toEqual([]);
    // What happens to it afterwards counts.
    const last = await merged();
    merge(pull);
    await announce(pull);
    expect(await runs(last)).toHaveLength(1);
  });

  it('writes its number in a comment', async () => {
    await rule({ kind: 'pull_merged' }, [
      { kind: 'comment', body: 'Merged in {pull request}. Check {issue} on development.' },
    ]);
    const key = await add();
    const pull = open({ title: key });
    await announce(pull);
    merge(pull);
    await announce(pull);
    const { body } = await world.manager.get(`${world.base}/issues/${key}/activity?show=comments`);
    expect((body as { entries: object[] }).entries).toMatchObject([
      { body: `Merged in #${pull.number}. Check ${key} on development.` },
    ]);
  });

  it('that names two issues moves both', async () => {
    await merged();
    const [one, two] = [await add(), await add()];
    const pull = open({ title: `${one} and ${two}` });
    await announce(pull);
    merge(pull);
    await announce(pull);
    expect([await statusOf(one), await statusOf(two)]).toEqual(['Done', 'Done']);
  });

  it('starts only the rules of a project that uses its repository', async () => {
    await world.manager.post(`${world.base}/projects`, { name: 'Other', key: 'RID' }).expect(201);
    const id = await opened();
    const key = await add('RID');
    await announce(open({ title: key }));
    expect(await runs(id)).toEqual([]);
    expect(await waitingJobs(world)).toEqual([]);
  });
});

describe('two pull requests for one issue', () => {
  const two = async () => {
    const key = await add();
    const pulls = [open({ title: key }), open({ title: key })] as const;
    await announce(...pulls);
    return { key, pulls };
  };

  it('wait for each other when the rule says every', async () => {
    const id = await merged();
    const { key, pulls } = await two();
    const [one, other] = pulls;
    merge(one);
    await announce(one);
    expect(await statusOf(key)).toBe('To do');
    expect(await runs(id)).toMatchObject([
      [expect.anything(), 'nothing', `Pull request ${other.number} is still open`],
    ]);
    merge(other);
    await announce(other);
    expect(await statusOf(key)).toBe('Done');
  });

  it('are complete when the last open one is closed instead', async () => {
    const id = await merged();
    const { key, pulls } = await two();
    merge(pulls[0]);
    await announce(pulls[0]);
    github.change(pulls[1], { state: 'closed' });
    await announce(pulls[1]);
    expect(await statusOf(key)).toBe('Done');
    expect((await runs(id))[0]![0]).toBe(`Pull request ${pulls[1].number} closed`);
  });

  it('do nothing when both are closed and none was merged', async () => {
    const id = await merged();
    const { key, pulls } = await two();
    for (const pull of pulls) {
      github.change(pull, { state: 'closed' });
      await announce(pull);
    }
    expect(await statusOf(key)).toBe('To do');
    expect((await runs(id))[0]).toEqual([
      `Pull request ${pulls[1].number} closed`,
      'nothing',
      'No pull request was merged',
    ]);
  });

  it("don't wait when the rule doesn't say every", async () => {
    await merged({ every: false });
    const { key, pulls } = await two();
    merge(pulls[1]);
    await announce(pulls[1]);
    expect(await statusOf(key)).toBe('Done');
  });

  it('merged at the same moment move it once', async () => {
    const id = await merged();
    const { key, pulls } = await two();
    pulls.forEach(merge);
    await announce(...pulls);
    expect(await statusOf(key)).toBe('Done');
    expect((await runs(id)).map(([, result]) => result).sort()).toEqual(['done', 'nothing']);
  });
});

describe('checks', () => {
  const failing = (sha: string) =>
    github.runs.set(sha, [{ status: 'completed', conclusion: 'failure' }]);
  const look = async (commit: { sha: string }) => {
    await refreshChecks(
      { id: crypto.randomUUID(), workspaceId: world.workspaceId },
      { repository: repository.id, commit: commit.sha },
    );
    await runJobs(world);
  };

  it('start a rule each time they begin to fail, whichever message says so', async () => {
    const id = await rule({ kind: 'checks_failed' }, [
      { kind: 'comment', body: 'Checks failed on {pull request}' },
    ]);
    const key = await add();
    const commit = newCommit();
    const pull = open({ title: key, commits: [commit] });
    await announce(pull);
    expect(await runs(id)).toEqual([]);
    failing(commit.sha);
    await look(commit);
    await look(commit);
    await announce(pull);
    expect(await runs(id)).toEqual([
      [`Checks failed on pull request ${pull.number}`, 'done', 'Added a comment'],
    ]);
    // Repaired, then broken again.
    github.runs.set(commit.sha, [{ status: 'completed', conclusion: 'success' }]);
    await look(commit);
    failing(commit.sha);
    await look(commit);
    expect(await runs(id)).toHaveLength(2);
    // A new commit that fails too, seen only when its checks had ended.
    const next = newCommit();
    failing(next.sha);
    github.change(pull, { commits: [commit, next] });
    await announce(pull);
    expect(await runs(id)).toHaveLength(3);
  });

  it('that failed before Kaj saw the pull request count, if it is new', async () => {
    const id = await rule({ kind: 'checks_failed' }, [to('In review')]);
    const commit = newCommit();
    failing(commit.sha);
    const [key, old] = [await add(), await add()];
    await announce(
      open({ title: key, commits: [commit] }),
      github.open(repository, { title: old, commits: [commit] }),
    );
    expect(await statusOf(key)).toBe('In review');
    expect(await statusOf(old)).toBe('To do');
    expect(await runs(id)).toHaveLength(1);
  });

  it('of a merged pull request, or that pass again before the rule runs, do nothing', async () => {
    const id = await rule({ kind: 'checks_failed' }, [to('In review')]);
    const key = await add();
    const commit = newCommit();
    const pull = open({ title: key, commits: [commit] });
    await announce(pull);
    failing(commit.sha);
    const work = { id: crypto.randomUUID(), workspaceId: world.workspaceId };
    const about = { repository: repository.id, commit: commit.sha };
    await refreshChecks(work, about);
    github.runs.set(commit.sha, [{ status: 'completed', conclusion: 'success' }]);
    await refreshChecks(work, about);
    await runJobs(world);
    expect(await runs(id)).toMatchObject([
      [expect.anything(), 'nothing', 'The checks no longer fail'],
    ]);
    merge(pull);
    await announce(pull);
    failing(commit.sha);
    await look(commit);
    expect(await runs(id)).toHaveLength(1);
    expect(await statusOf(key)).toBe('To do');
  });
});
