import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withWorkspace } from '../src/db/client.js';
import { planPastTries } from '../src/services/github/past-tries.js';
import { refreshChecks } from '../src/services/github/pull-requests.js';
import {
  fixesInMoves,
  fixesInPulls,
  readFixes,
  readMistakes,
  type TriedPull,
} from '../src/services/suggestions/fixes.js';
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
import { asOwner, createWorld, type World } from './helpers/world.js';

/* Remembering how every commit did, and counting how often an issue had to be fixed. */

let github: FakeGithub;
let world: World;
let installation: number;
let repository: Repository;
beforeAll(async () => {
  github = await fakeGithub();
});
afterAll(() => github.stop());
beforeEach(async () => {
  world = await createWorld();
  ({ installation, repository } = await useRepository(github, world));
  await runJobs(world);
  github.asked.length = 0;
});

const newIssue = async () => {
  const { body } = await world.developer
    .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'A task' })
    .expect(201);
  return body as { id: string; key: string };
};
const announce = async (pull: FakePull, where = repository) => {
  await github.announcePull(installation, where, pull);
  await runJobs(world);
};
const done = (conclusion: string, at = '2026-12-26T16:00:56Z') => ({
  status: 'completed',
  conclusion,
  completed_at: at,
});
const report = (commit: string, conclusion: string, at?: string) => {
  github.runs.set(commit, [done(conclusion, at)]);
  return refreshChecks(
    { id: crypto.randomUUID(), workspaceId: world.workspaceId },
    { repository: repository.id, commit },
  );
};
const push = async (pull: FakePull, message = 'Fix the mistake', at = '2026-12-26T16:02:49Z') => {
  const commit = newCommit(message, undefined, at);
  github.change(pull, { commits: [...pull.commits, commit] });
  await announce(pull);
  return commit.sha;
};
const headOf = (pull: FakePull) => pull.commits.at(-1)!.sha;
const triesOf = async () =>
  (
    await asOwner<{ commit: string; result: string }>(
      `select commit, result from pull_request_tries where workspace_id = $1 order by happened_at, commit`,
      [world.workspaceId],
    )
  ).map((row) => [row.commit, row.result]);
const inside = <T>(fn: Parameters<typeof withWorkspace<T>>[1]) =>
  withWorkspace({ workspaceId: world.workspaceId, userId: world.developer.id }, fn);
const reasonsOf = async ({ id }: { id: string }) =>
  (await inside((tx) => readFixes(tx, world.projectId, [id])))
    .get(id)!
    .fixes.map((fix) => fix.reason);
const mistakesOf = ({ id }: { id: string }) =>
  inside(async (tx) =>
    (await readMistakes(tx, await readFixes(tx, world.projectId, [id]))).get(id),
  );

describe('a try', () => {
  let issue: { id: string; key: string };
  let pull: FakePull;
  beforeEach(async () => {
    issue = await newIssue();
    pull = github.open(repository, { title: issue.key });
    await announce(pull);
  });

  it('that fails and is followed by a newer commit was fixed once', async () => {
    const first = headOf(pull);
    await report(first, 'failure');
    // Nobody has done anything about it yet.
    expect(await reasonsOf(issue)).toEqual([]);
    const second = await push(pull);
    await report(second, 'success', '2026-12-26T16:03:10Z');
    expect(await triesOf()).toEqual([
      [first, 'failed'],
      [second, 'passed'],
    ]);
    expect(await reasonsOf(issue)).toEqual(['tests']);
  });

  it('that fails and then passes on the same commit was only unsteady', async () => {
    await report(headOf(pull), 'failure', '2026-12-26T16:00:00Z');
    await report(headOf(pull), 'success', '2026-12-26T16:05:00Z');
    await push(pull, 'More work');
    expect(await triesOf()).toEqual([[pull.commits[0]!.sha, 'passed']]);
    expect(await reasonsOf(issue)).toEqual([]);
  });

  it('keeps the later result when an older answer arrives last', async () => {
    await report(headOf(pull), 'success', '2026-12-26T16:05:00Z');
    await asOwner(
      `update pull_requests set checks_read_at = '2026-01-01' where workspace_id = $1`,
      [world.workspaceId],
    );
    await report(headOf(pull), 'failure', '2026-12-26T16:00:00Z');
    expect(await triesOf()).toEqual([[headOf(pull), 'passed']]);
  });

  it.each(['cancelled', 'action_required', 'stale'])(
    'is not made by a run that was "%s"',
    async (conclusion) => {
      await report(headOf(pull), conclusion);
      await push(pull);
      expect(await triesOf()).toEqual([]);
    },
  );

  it('counts when its tests end after a newer commit was pushed', async () => {
    const first = headOf(pull);
    await push(pull);
    await report(first, 'failure');
    expect(await triesOf()).toEqual([[first, 'failed']]);
    expect(await reasonsOf(issue)).toEqual(['tests']);
  });

  it('counts when its commit was rewritten away', async () => {
    const [kept, wrong] = [newCommit('Kept'), newCommit('Wrong')];
    github.change(pull, { commits: [kept, wrong] });
    await announce(pull);
    await report(wrong.sha, 'failure');
    github.change(pull, { commits: [kept, newCommit('Right', undefined, '2026-12-26T16:09:00Z')] });
    await announce(pull);
    expect(await reasonsOf(issue)).toEqual(['tests']);
    expect(await mistakesOf(issue)).toEqual([{ text: 'Right', from: 'commit' }]);
  });

  it('is fixed after a review that wanted changes, and only by a newer commit', async () => {
    const first = headOf(pull);
    const asked = {
      login: 'nadia',
      state: 'CHANGES_REQUESTED',
      commit: first,
      at: '2026-12-26T16:01:00Z',
    };
    // The tests pass, before and after the review. It still needed changes.
    await report(first, 'success', '2026-12-26T16:00:00Z');
    github.change(pull, { reviews: [asked] });
    await announce(pull);
    await report(first, 'success', '2026-12-26T16:30:00Z');
    expect(await triesOf()).toEqual([[first, 'changes']]);
    expect(await reasonsOf(issue)).toEqual([]);
    const second = await push(pull);
    // Approving a later commit doesn't undo it.
    const approved = { login: 'nadia', state: 'APPROVED', commit: second };
    github.change(pull, { reviews: [asked, approved] });
    await announce(pull);
    expect(await reasonsOf(issue)).toEqual(['review']);
  });

  it("doesn't count in a pull request from a fork, which anyone can open", async () => {
    github.change(pull, { fork: 'yes' });
    await announce(pull);
    await report(headOf(pull), 'failure');
    await push(pull);
    expect(await triesOf()).toHaveLength(1);
    expect(await reasonsOf(issue)).toEqual([]);
  });

  it("doesn't count while the project doesn't use the repository", async () => {
    await report(headOf(pull), 'failure');
    await push(pull);
    const [used] = await asOwner<{ id: string }>(
      'select repository_id as id from project_repositories where workspace_id = $1',
      [world.workspaceId],
    );
    const use = (repositories: string[], project = 'MED') =>
      world.admin
        .put(`${world.base}/projects/${project}/repositories`, { repositories })
        .expect(204);
    // Another project still does, so the pull request is there and only this project can't see it.
    await world.admin.post(`${world.base}/projects`, { key: 'RID', name: 'Rider' }).expect(201);
    await use([used!.id], 'RID');
    await use([]);
    expect(await reasonsOf(issue)).toEqual([]);
    await use([used!.id]);
    expect(await reasonsOf(issue)).toEqual(['tests']);
  });

  it("doesn't count after someone unlinked it", async () => {
    await report(headOf(pull), 'failure');
    await push(pull);
    expect(await reasonsOf(issue)).toEqual(['tests']);
    const { body } = await world.developer.get(`${world.base}/issues/${issue.key}`).expect(200);
    await world.developer
      .delete(`${world.base}/issues/${issue.key}/pull-requests/${body.pullRequests[0].id}`)
      .expect(204);
    expect(await reasonsOf(issue)).toEqual([]);
  });
});

describe('two pull requests for one issue', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 26, 16, minute));
  const commit = (sha: string, minute: number) => ({ sha, message: sha, at: at(minute) });
  const given = (fields: Partial<TriedPull>): TriedPull => ({
    repositoryId: 'web',
    state: 'merged',
    headCommit: fields.commits?.at(-1)?.sha ?? '',
    commits: [],
    tries: [],
    ...fields,
  });
  const failed = (sha: string, minute: number) => ({
    commit: sha,
    result: 'failed' as const,
    at: at(minute),
  });
  const passed = (sha: string, minute: number) => ({
    ...failed(sha, minute),
    result: 'passed' as const,
  });

  it('are fixed once when the first was given up and the second put it right', () => {
    const first = given({ state: 'closed', commits: [commit('a', 0)], tries: [failed('a', 1)] });
    const second = given({ commits: [commit('b', 5)], tries: [passed('b', 6)] });
    expect(fixesInPulls([first, second])).toEqual([
      { reason: 'tests', at: at(1), until: at(5), message: 'b' },
    ]);
  });

  it('are fixed once when both have the commit that failed', () => {
    const first = given({ state: 'closed', commits: [commit('a', 0)], tries: [failed('a', 1)] });
    const second = given({
      commits: [commit('a', 0), commit('b', 5)],
      tries: [failed('a', 1), passed('b', 6)],
    });
    expect(fixesInPulls([first, second])).toHaveLength(1);
  });

  it('are two halves of the work when they are in different repositories', () => {
    const web = given({ state: 'merged', commits: [commit('a', 0)], tries: [failed('a', 1)] });
    const api = given({ repositoryId: 'api', commits: [commit('b', 5)], tries: [passed('b', 6)] });
    expect(fixesInPulls([web, api])).toEqual([]);
    expect(fixesInPulls([{ ...web, state: 'closed' }, api])).toEqual([]);
  });

  it('add up when each was fixed', () => {
    const one = (name: string, repositoryId: string) =>
      given({
        repositoryId,
        commits: [commit(`${name}1`, 0), commit(`${name}2`, 5)],
        tries: [failed(`${name}1`, 1), passed(`${name}2`, 6)],
      });
    expect(fixesInPulls([one('a', 'web'), one('b', 'api')])).toHaveLength(2);
  });

  it('say nothing when GitHub gave no results', () => {
    expect(fixesInPulls([given({ commits: [commit('a', 0), commit('b', 1)] })])).toBeNull();
    expect(fixesInPulls([])).toBeNull();
  });
});

describe('without results from GitHub', () => {
  const moveTo = async (key: string, name: string) => {
    const { body } = await world.developer.get(`${world.base}/projects/MED`).expect(200);
    const status = body.statuses.find((one: { name: string }) => one.name === name);
    const { body: now } = await world.developer.get(`${world.base}/issues/${key}`).expect(200);
    await world.developer
      .patch(`${world.base}/issues/${key}`, { statusId: status.id, version: now.version })
      .expect(200);
  };

  it('every move back to an earlier status counts', async () => {
    const issue = await newIssue();
    for (const name of ['In progress', 'In review', 'In progress']) await moveTo(issue.key, name);
    await world.developer
      .post(`${world.base}/issues/${issue.key}/comments`, { body: 'It counted twice.\n\nSorry.' })
      .expect(201);
    for (const name of ['In review', 'Done']) await moveTo(issue.key, name);
    expect(await reasonsOf(issue)).toEqual(['moved']);
    expect(await mistakesOf(issue)).toEqual([{ text: 'It counted twice.', from: 'comment' }]);
  });

  it('a status that was removed since has no place, so moves from it say nothing', () => {
    const at = new Date();
    expect(fixesInMoves([{ from: 'gone', to: 'a', at }], ['a', 'b'])).toEqual([]);
    expect(fixesInMoves([{ from: 'b', to: 'a', at }], ['a', 'b'])).toHaveLength(1);
    expect(fixesInMoves([{ from: 'a', to: 'b', at }], ['a', 'b'])).toEqual([]);
  });
});

describe('what went wrong', () => {
  it('is quoted from the first comment after the failure, or else the next commit', async () => {
    const issue = await newIssue();
    const pull = github.open(repository, { title: issue.key });
    await announce(pull);
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const say = (body: string) =>
      world.developer.post(`${world.base}/issues/${issue.key}/comments`, { body }).expect(201);
    await say('Before anything went wrong');
    await asOwner(
      `update comments set created_at = now() - interval '1 hour' where workspace_id = $1`,
      [world.workspaceId],
    );
    await report(headOf(pull), 'failure', ago(10));
    await push(pull, 'Round the total, not each line', ago(5));
    expect(await mistakesOf(issue)).toEqual([
      { text: 'Round the total, not each line', from: 'commit' },
    ]);
    await say(`A payment was ${'counted '.repeat(40)}twice`);
    await asOwner(
      `update comments set created_at = now() - interval '7 minutes'
       where workspace_id = $1 and body like 'A payment%'`,
      [world.workspaceId],
    );
    const [quoted] = (await mistakesOf(issue))!;
    expect(quoted).toMatchObject({
      from: 'comment',
      text: expect.stringMatching(/^A payment.+…$/),
    });
    expect(quoted!.text.length).toBeLessThanOrEqual(200);
  });

  it('is not quoted from what a rule wrote, or from a comment that was deleted', async () => {
    const issue = await newIssue();
    const pull = github.open(repository, { title: issue.key });
    await announce(pull);
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    await report(headOf(pull), 'failure', ago(10));
    await push(pull, 'Count it once', ago(1));
    for (const body of ['Written by a rule', 'Deleted since']) {
      await world.developer
        .post(`${world.base}/issues/${issue.key}/comments`, { body })
        .expect(201);
    }
    await asOwner(
      `with rule as (
         insert into automation_rules (workspace_id, project_id, name, position, trigger, conditions,
           actions, enabled, acts_for)
         values ($1, $2, 'A rule', 0, '{"kind":"comment"}', '[]', '[]', false, $3) returning id)
       update comments set created_at = now() - interval '5 minutes',
         automation_rule_id = case when body like 'Written%' then (select id from rule) end,
         deleted_at = case when body like 'Deleted%' then now() end
       where workspace_id = $1`,
      [world.workspaceId, world.projectId, world.manager.id],
    );
    expect(await mistakesOf(issue)).toEqual([{ text: 'Count it once', from: 'commit' }]);
  });

  it("is not quoted from a merge, which GitHub's own words describe", async () => {
    const issue = await newIssue();
    const pull = github.open(repository, { title: issue.key });
    await announce(pull);
    await report(headOf(pull), 'failure');
    await push(pull, "Merge branch 'main' into med-1");
    expect(await mistakesOf(issue)).toEqual([]);
  });
});

describe('the past', () => {
  /** As SIM-7 is on development: the first commit was never tested, because two came at once. */
  const likeSim7 = (key: string) => {
    const commits = [
      newCommit('Sort by the earliest date for delivery fees', undefined, '2026-12-26T15:59:49Z'),
      newCommit('Test: sort by the earliest date', undefined, '2026-12-26T16:00:16Z'),
      newCommit('Fix the mistake', undefined, '2026-12-26T16:02:49Z'),
    ];
    github.runs.set(commits[1]!.sha, [done('failure', '2026-12-26T16:00:56Z')]);
    github.runs.set(commits[2]!.sha, [done('success', '2026-12-26T16:03:20Z')]);
    return github.open(repository, { title: key, state: 'closed', merged: true, commits });
  };
  /** As if Kaj had saved it before it counted tries. */
  const forget = async () => {
    await asOwner('delete from pull_request_tries where workspace_id = $1', [world.workspaceId]);
    await asOwner('update pull_requests set tries_read_at = null where workspace_id = $1', [
      world.workspaceId,
    ]);
  };
  const waiting = async () =>
    (await waitingJobs(world)).filter((job) => job.kind === 'github.tries').length;

  it('is read once, for pull requests that Kaj already has', async () => {
    const [fixed, right] = [await newIssue(), await newIssue()];
    const pull = likeSim7(fixed.key);
    const fine = github.open(repository, { title: right.key, state: 'closed', merged: true });
    github.runs.set(headOf(fine), [done('success')]);
    await announce(pull);
    await announce(fine);
    await forget();

    await planPastTries();
    await planPastTries();
    expect(await waiting()).toBe(2);
    await runJobs(world);
    expect(
      (await triesOf()).filter(([commit]) => pull.commits.some((c) => c.sha === commit)),
    ).toEqual([
      [pull.commits[1]!.sha, 'failed'],
      [pull.commits[2]!.sha, 'passed'],
    ]);
    expect(await reasonsOf(fixed)).toEqual(['tests']);
    expect(await reasonsOf(right)).toEqual([]);
    github.asked.length = 0;
    await planPastTries();
    expect(await waiting()).toBe(0);
    expect(github.asked).toEqual([]);
  });

  it('is read within the hour for a pull request first seen with several commits', async () => {
    const issue = await newIssue();
    await announce(likeSim7(issue.key));
    await planPastTries();
    expect(await waiting()).toBe(1);
    await runJobs(world);
    expect(await reasonsOf(issue)).toEqual(['tests']);
  });

  it("isn't asked about when there is only one commit", async () => {
    const issue = await newIssue();
    const pull = github.open(repository, { title: issue.key });
    await announce(pull);
    await planPastTries();
    expect(await waiting()).toBe(0);
  });

  it('waits when it failed today, and while no project uses the repository', async () => {
    const issue = await newIssue();
    const pull = likeSim7(issue.key);
    await announce(pull);
    const due = async (failed: string) => {
      await forget();
      await asOwner('delete from jobs where workspace_id = $1', [world.workspaceId]);
      await asOwner(
        `insert into jobs (workspace_id, kind, payload, failed_at)
         values ($1, 'github.tries', $2, now() - $3::interval)`,
        [world.workspaceId, { repository: repository.id, number: pull.number }, failed],
      );
      await planPastTries();
      return waiting();
    };
    expect(await due('2 hours')).toBe(0);
    expect(await due('25 hours')).toBe(1);
    await world.admin
      .put(`${world.base}/projects/MED/repositories`, { repositories: [] })
      .expect(204);
    expect(await due('25 hours')).toBe(0);
  });

  it('is read a part at a time, the latest first', async () => {
    const issue = await newIssue();
    const pull = github.open(repository, { title: issue.key });
    await announce(pull);
    await asOwner(
      `insert into pull_requests (workspace_id, repository_id, number, title, branch, base_branch, author,
         state, review, checks, from_fork, head_commit, commit_count, opened_at, github_updated_at, read_at, checks_read_at)
       select workspace_id, repository_id, 1000 + n, title, branch, base_branch, author, state, review, checks,
         from_fork, head_commit, commit_count, opened_at, now() - n * interval '1 minute', read_at, checks_read_at
       from pull_requests, generate_series(1, 130) n where workspace_id = $1`,
      [world.workspaceId],
    );
    await planPastTries();
    const numbers = (await waitingJobs(world)).map(
      (job) => (job.payload as { number: number }).number,
    );
    expect(numbers).toHaveLength(100);
    expect(Math.max(...numbers)).toBe(1100);
    await asOwner('delete from jobs where workspace_id = $1', [world.workspaceId]);
    await asOwner('update pull_requests set tries_read_at = now() where workspace_id = $1', [
      world.workspaceId,
    ]);
  });
});
