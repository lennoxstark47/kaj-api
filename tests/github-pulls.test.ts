import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { board, issue, projectActivity } from '../src/contract/index.js';
import { findKeys } from '../src/services/github/keys.js';
import { checksJob, pullRequestJob } from '../src/services/github/kinds.js';
import {
  readOldAgain,
  refreshChecks,
  refreshPullRequest,
} from '../src/services/github/pull-requests.js';
import { WaitUntil } from '../src/services/jobs.js';
import {
  deliver,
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

/* Reading pull requests from GitHub, and linking them by the keys they name. */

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
afterEach(() => {
  github.trouble.answer = null;
  github.trouble.hold = null;
});

const newIssue = async (project = 'MED') => {
  const { body } = await world.developer
    .post(`${world.base}/issues`, { project, type: 'task', title: 'A task' })
    .expect(201);
  return (body as { key: string }).key;
};
const pullsOf = async (key: string) => {
  const { body } = await world.developer.get(`${world.base}/issues/${key}`).expect(200);
  return (body as z.infer<typeof issue>).pullRequests!;
};
/** GitHub says that something changed, and Kaj does what follows. */
const announce = async (...pulls: FakePull[]) => {
  for (const pull of pulls) await github.announcePull(installation, repository, pull);
  await runJobs(world);
};
const historyOf = async (key: string) =>
  (
    await asOwner<{ action: string; on_github: boolean; actor_id: string }>(
      `select a.action, a.github_installation_id is not null as on_github, a.actor_id
       from activity a join issues i on i.id = a.issue_id
       where a.workspace_id = $1 and i.number = $2 and a.action like 'development.%'
       order by a.created_at, a.action`,
      [world.workspaceId, Number(key.split('-')[1])],
    )
  ).map((row) => row.action.replace('development.', ''));
const work = () => ({ id: crypto.randomUUID(), workspaceId: world.workspaceId });
const askedFor = () => github.asked.map((one) => one.path.replace(/\?.*/, ''));

describe('keys', () => {
  const found = (text: string, projects = ['MED', 'A1']) =>
    findKeys([text], projects).map((key) => `${key.project}-${key.number}`);

  it.each([
    ['feature/med-42-split-orders', ['MED-42']],
    ['MED-42: and MED-43, (Med-44) a1-7', ['MED-42', 'MED-43', 'MED-44', 'A1-7']],
    ['fix-med-42', ['MED-42']],
    ['release_med-42_final', ['MED-42']],
    ['MED-42 med-42 Med-42', ['MED-42']],
    ['XMED-42 MED-42x 3MED-42 ÉMED-42', []],
    ['MED-421', ['MED-421']],
    ['MED-0 MED-042 MED 42 MED- 42', []],
    ['RID-42 UTF-8', []],
  ])('in "%s" are %j', (text, keys) => {
    expect(found(text)).toEqual(keys);
  });

  it('are found quickly in the longest text that GitHub allows', () => {
    const start = performance.now();
    for (const text of ['a'.repeat(65_536), 'med-'.repeat(16_384), 'a-1'.repeat(21_845)]) {
      found(text);
    }
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('a pull request that names an issue', () => {
  it('shows on the issue with everything about it, and says so in history', async () => {
    const key = await newIssue();
    const first = newCommit('Add the second time\n\nMED-999 in the long part', 'arif-h');
    const last = newCommit('Show a time for each pharmacy');
    const pull = github.open(repository, {
      title: 'Show two delivery times',
      body: 'A long secret description',
      branch: `feature/${key.toLowerCase()}-times`,
      commits: [first, last],
      reviewers: ['nadia'],
    });
    github.runs.set(last.sha, [{ status: 'completed', conclusion: 'success' }]);
    await announce(pull);

    expect(await pullsOf(key)).toEqual([
      {
        id: expect.any(String),
        repository: repository.full_name,
        number: pull.number,
        title: 'Show two delivery times',
        url: github.addressOf(repository, pull),
        branch: pull.branch,
        baseBranch: 'main',
        author: 'priya-sen',
        state: 'open',
        review: 'waiting',
        checks: 'passed',
        fromFork: false,
        updating: true,
        openedAt: '2026-12-20T10:00:00.000Z',
        updatedAt: pull.updated.toISOString(),
        mergedAt: null,
        closedAt: null,
        commits: [
          { sha: last.sha, message: last.message, author: 'Priya Sen', at: expect.any(String) },
          {
            sha: first.sha,
            message: 'Add the second time',
            author: 'arif-h',
            at: '2026-12-21T10:00:00.000Z',
          },
        ],
        commitCount: 2,
      },
    ]);
    const { body } = await world.developer
      .get(`${world.base}/projects/MED/activity?by=github`)
      .expect(200);
    expect((body as z.infer<typeof projectActivity>).changes).toMatchObject([
      {
        action: 'development.linked',
        by: { id: world.admin.id },
        throughClaude: false,
        throughGithub: true,
        issue: { key },
        newValue: { pullRequest: { number: pull.number, title: 'Show two delivery times' } },
      },
    ]);
    const kept = await asOwner(
      `select (select json_agg(p) from pull_requests p where workspace_id = $1)::text
         || (select json_agg(c) from pull_request_commits c where workspace_id = $1)::text
         || (select json_agg(a) from activity a where workspace_id = $1)::text
         || (select json_agg(j) from jobs j where workspace_id = $1)::text as all`,
      [world.workspaceId],
    );
    expect(JSON.stringify(kept)).not.toMatch(/private\.example|secret description|long part/);
  });

  it('is found when a project starts to use its repository', async () => {
    const [first, second] = [await newIssue(), await newIssue()];
    const other = await createWorld();
    const theirs = await useRepository(github, other);
    world = other;
    ({ installation, repository } = theirs);
    await newIssue();
    // Of 130 open ones, over two pages, two name an issue.
    for (let n = 0; n < 130; n += 1) {
      github.open(repository, n === 5 ? { title: first } : n === 125 ? { body: second } : {});
    }
    await newIssue();
    github.open(repository, { title: first, state: 'closed' });
    await runJobs(world);
    expect((await pullsOf(first)).map((pull) => pull.number)).toEqual([6]);
    expect((await pullsOf(second)).map((pull) => pull.number)).toEqual([126]);
  });

  it('is asked about once, and forgotten, when it names no issue', async () => {
    await newIssue();
    await announce(github.open(repository, { title: 'MED-77 and RID-1 and MED' }));
    expect(askedFor().filter((path) => path.startsWith('/repos/'))).toEqual([
      `/repos/${repository.full_name}/pulls/1`,
    ]);
    expect(
      await asOwner('select 1 from pull_requests where workspace_id = $1', [world.workspaceId]),
    ).toEqual([]);
  });

  it("isn't read at all when no project uses its repository", async () => {
    const key = await newIssue();
    await world.admin
      .put(`${world.base}/projects/MED/repositories`, { repositories: [] })
      .expect(204);
    await announce(github.open(repository, { title: key }));
    expect(askedFor()).toEqual([]);
  });

  it('belongs to at most 10 issues, the first that it names', async () => {
    const keys: string[] = [];
    for (let n = 0; n < 12; n += 1) keys.push(await newIssue());
    const pull = github.open(repository, { title: keys.slice(6).join(' '), body: keys.join(' ') });
    await announce(pull);
    const linked = await Promise.all(keys.map(async (key) => (await pullsOf(key)).length));
    // From the title 7 to 12, then from the description 1 to 4.
    expect(linked).toEqual([1, 1, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1]);
  });

  it("ignores a key from a project that doesn't use the repository", async () => {
    await world.admin.post(`${world.base}/projects`, { key: 'RID', name: 'Rider' }).expect(201);
    const { body } = await world.admin
      .post(`${world.base}/issues`, { project: 'RID', type: 'task', title: 'Theirs' })
      .expect(201);
    const theirs = (body as { key: string }).key;
    const ours = await newIssue();
    await announce(github.open(repository, { title: `${theirs} ${ours}` }));
    expect(await pullsOf(ours)).toHaveLength(1);
    const seen = await world.admin.get(`${world.base}/issues/${theirs}`).expect(200);
    expect((seen.body as z.infer<typeof issue>).pullRequests).toBeUndefined();
  });
});

describe('when it changes on GitHub', () => {
  let key: string;
  let pull: FakePull;
  const now = async () => (await pullsOf(key))[0]!;
  beforeEach(async () => {
    key = await newIssue();
    pull = github.open(repository, { title: `${key} Split orders` });
    await announce(pull);
  });

  it('loses its link when the key is edited out, and gets it back', async () => {
    github.change(pull, { title: 'Split orders' });
    await announce(pull);
    expect(await pullsOf(key)).toEqual([]);
    github.change(pull, { body: `For ${key}` });
    await announce(pull);
    expect(await pullsOf(key)).toHaveLength(1);
    expect(await historyOf(key)).toEqual(['linked', 'unlinked', 'linked']);
  });

  it('is merged, closed or opened again, and each is in history once', async () => {
    github.change(pull, { state: 'closed' });
    await announce(pull);
    expect(await now()).toMatchObject({ state: 'closed', closedAt: pull.updated.toISOString() });
    github.change(pull, { state: 'open', draft: true });
    await announce(pull);
    expect(await now()).toMatchObject({ state: 'draft', closedAt: null });
    github.change(pull, { draft: false });
    await announce(pull);
    expect((await now()).state).toBe('open');
    github.change(pull, { state: 'closed', merged: true });
    // The same message twice, and one more job that was already waiting.
    await announce(pull, pull);
    await announce(pull);
    expect(await now()).toMatchObject({ state: 'merged', mergedAt: pull.updated.toISOString() });
    expect(await historyOf(key)).toEqual(['linked', 'closed', 'reopened', 'merged']);
  });

  it('keeps the newest answer when an older one arrives last', async () => {
    let release = () => {};
    const until = new Promise<void>((resolve) => (release = resolve));
    const payload = { repository: repository.id, number: pull.number };
    // The first job has its answer, and is slow with the commits.
    github.asked.length = 0;
    github.trouble.hold = { paths: /\/commits$/, until };
    const slow = refreshPullRequest(work(), payload);
    await expect.poll(() => askedFor().some((path) => path.endsWith('/commits'))).toBe(true);
    github.trouble.hold = null;
    github.change(pull, { title: `${key} Newer`, state: 'closed', merged: true });
    await refreshPullRequest(work(), payload);
    release();
    await slow;
    expect(await now()).toMatchObject({ title: `${key} Newer`, state: 'merged' });
    expect(await historyOf(key)).toEqual(['linked', 'merged']);
  });

  it('forgets the commits of a branch that was rewritten', async () => {
    const [kept, squashed] = [newCommit('Kept'), newCommit('Squashed')];
    github.change(pull, { commits: [kept, newCommit('Gone'), newCommit('Gone too')] });
    await announce(pull);
    expect((await now()).commits.map((one) => one.message)).toEqual(['Gone too', 'Gone', 'Kept']);
    github.change(pull, { commits: [kept, squashed] });
    await announce(pull);
    expect((await now()).commits.map((one) => one.message)).toEqual(['Squashed', 'Kept']);
    expect(
      await asOwner(
        `select 1 from pull_request_commits where workspace_id = $1 and message like 'Gone%'`,
        [world.workspaceId],
      ),
    ).toEqual([]);
  });

  it('keeps 250 commits, and says how many there are', async () => {
    const commits = Array.from({ length: 312 }, (_, n) => newCommit(`Commit ${n + 1}`));
    github.change(pull, { commits });
    await announce(pull);
    const { commits: shown, commitCount } = await now();
    expect(shown).toHaveLength(250);
    expect([shown[0]!.message, shown.at(-1)!.message]).toEqual(['Commit 250', 'Commit 1']);
    expect(commitCount).toBe(312);
  });

  it.each(['yes', 'deleted'] as const)('is marked as from a fork (%s)', async (fork) => {
    const last = newCommit();
    github.change(pull, { fork, commits: [last] });
    await announce(pull);
    expect(await now()).toMatchObject({ fromFork: true, checks: 'none' });
    // GitHub's message about checks doesn't name the pull request, only the commit.
    github.runs.set(last.sha, [{ status: 'completed', conclusion: 'failure' }]);
    await deliver('check_run', {
      installation: { id: installation },
      repository: { id: repository.id },
      check_run: { head_sha: last.sha, pull_requests: [] },
    }).expect(202);
    await runJobs(world);
    expect((await now()).checks).toBe('failed');
  });

  it.each([
    [['APPROVED'], 'approved'],
    [['CHANGES_REQUESTED'], 'changes'],
    [['CHANGES_REQUESTED', 'APPROVED'], 'approved'],
    [['APPROVED', 'COMMENTED'], 'approved'],
    [['CHANGES_REQUESTED', 'DISMISSED'], 'none'],
    [['COMMENTED'], 'none'],
  ])('sums up the reviews %j of one person as "%s"', async (states, review) => {
    github.change(pull, { reviews: states.map((state) => ({ login: 'nadia', state })) });
    await announce(pull);
    expect((await now()).review).toBe(review);
  });

  it('needs changes as long as one reviewer says so', async () => {
    github.change(pull, {
      reviews: [
        { login: 'nadia', state: 'CHANGES_REQUESTED' },
        { login: 'tanvir', state: 'APPROVED' },
      ],
    });
    await announce(pull);
    expect((await now()).review).toBe('changes');
  });

  it("is written safely, whatever GitHub's text holds", async () => {
    const title = `${key} \u0000<b>\ud800 ${'é'.repeat(400)}`;
    github.change(pull, { title, commits: [newCommit('\nEmpty first line')] });
    await announce(pull);
    const shown = await now();
    expect(shown.title).toMatch(new RegExp(`^${key} <b>\ufffd é+$`));
    expect(shown.title).toHaveLength(300);
    expect(shown.commits[0]!.message).toBe('');
  });
});

describe('checks', () => {
  const done = (conclusion: string) => ({ status: 'completed', conclusion });
  const running = { status: 'in_progress', conclusion: null };
  let key: string;
  let pull: FakePull;
  const checksOf = async () => (await pullsOf(key))[0]!.checks;
  const head = () => pull.commits.at(-1)!.sha;
  const report = async (commit = head()) =>
    refreshChecks(work(), checksJob.payload.parse({ repository: repository.id, commit }));
  beforeEach(async () => {
    key = await newIssue();
    pull = github.open(repository, { title: key });
    await announce(pull);
  });

  it.each([
    [[], 'none'],
    [[running], 'running'],
    [[done('success'), { status: 'queued', conclusion: null }], 'running'],
    [[done('success'), done('neutral'), done('skipped')], 'passed'],
    [[done('failure'), running], 'failed'],
    [[done('success'), done('timed_out')], 'failed'],
    [[done('cancelled')], 'failed'],
  ])('%j are shown as "%s"', async (runs, result) => {
    github.runs.set(head(), runs);
    await report();
    expect(await checksOf()).toBe(result);
  });

  it('are counted over every page', async () => {
    github.runs.set(head(), [...Array.from({ length: 120 }, () => done('success')), running]);
    await report();
    expect(await checksOf()).toBe('running');
  });

  it('of an earlier commit change nothing, and are not asked for', async () => {
    const old = head();
    github.change(pull, { commits: [...pull.commits, newCommit()] });
    await announce(pull);
    github.asked.length = 0;
    github.runs.set(old, [done('failure')]);
    await report(old);
    expect(askedFor()).toEqual([]);
    expect(await checksOf()).toBe('none');
  });

  it('wait while their pull request is being read', async () => {
    const next = newCommit();
    github.change(pull, { commits: [next] });
    await asOwner(
      `insert into jobs (workspace_id, kind, payload, taken_until, attempts)
       values ($1, $2, $3, now() + interval '5 minutes', 1)`,
      [world.workspaceId, pullRequestJob.name, { repository: repository.id, number: pull.number }],
    );
    await expect(report(next.sha)).rejects.toBeInstanceOf(WaitUntil);
  });
});

describe('GitHub', () => {
  it('may say to wait, and then nothing is saved or lost', async () => {
    const key = await newIssue();
    const pull = github.open(repository, { title: key });
    await github.announcePull(installation, repository, pull);
    github.trouble.answer = { status: 403, headers: { 'retry-after': '120' } };
    const error = await runJobs(world).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(WaitUntil);
    expect(+(error as WaitUntil).time - Date.now()).toBeGreaterThan(110_000);
    expect(await pullsOf(key)).toEqual([]);
    expect(await waitingJobs(world)).toHaveLength(1);
    github.trouble.answer = null;
    await runJobs(world);
    expect(await pullsOf(key)).toHaveLength(1);
  });

  it('may have renamed the repository. Kaj asks for the new name, and follows no redirect', async () => {
    const key = await newIssue();
    const pull = github.open(repository, { title: key });
    github.rename(repository, 'shebok-health/shop');
    await announce(pull);
    expect((await pullsOf(key))[0]).toMatchObject({
      repository: 'shebok-health/shop',
      url: github.addressOf(repository, pull),
    });
    expect(askedFor().filter((path) => path.startsWith('/repositories/'))).toEqual([]);
  });

  it('may have given the old name to another repository', async () => {
    const key = await newIssue();
    const there = github.installations.get(installation)!;
    const old = repository.full_name;
    const pull = github.open(repository, { title: `${key} ours` });
    repository.full_name = 'shebok-health/moved';
    const newcomer = { id: repository.id + 5, full_name: old, private: true };
    there.repositories.push(newcomer);
    github.open(newcomer, { title: `${key} not ours` });
    await announce(pull);
    expect((await pullsOf(key)).map((one) => one.title)).toEqual([`${key} ours`]);
  });

  it('may no longer have the repository, or the pull request', async () => {
    const key = await newIssue();
    const pull = github.open(repository, { title: key });
    await announce(pull);
    // A pull request that isn't there.
    await announce({ ...pull, number: 999 });
    github.installations.get(installation)!.repositories = [];
    await announce(pull);
    expect(await pullsOf(key)).toMatchObject([{ number: pull.number }]);
  });

  it('may be paused. Everything is read again afterwards', async () => {
    const key = await newIssue();
    const pull = github.open(repository, { title: key });
    await announce(pull);
    const there = github.installations.get(installation)!;
    const tell = async (action: string) => {
      await deliver('installation', {
        action,
        installation: { id: installation, account: { login: there.login } },
        sender: { id: 1 },
      }).expect(202);
      await runJobs(world);
    };
    there.suspended_at = '2026-12-25T10:00:00Z';
    await tell('suspend');
    expect(await pullsOf(key)).toMatchObject([{ state: 'open', updating: false }]);
    // Nobody hears of this one.
    github.change(pull, { state: 'closed', merged: true });
    there.suspended_at = null;
    await tell('unsuspend');
    expect(await pullsOf(key)).toMatchObject([{ state: 'merged', updating: true }]);
  });

  it('is asked again about whatever was not read for a day', async () => {
    const key = await newIssue();
    const pull = github.open(repository, { title: key });
    await announce(pull);
    github.change(pull, { state: 'closed', merged: true });
    const fresh = github.open(repository, { title: `${key} too` });
    await readOldAgain();
    expect(await waitingJobs(world)).toEqual([]);

    for (const table of ['github_installations', 'github_repositories']) {
      await asOwner(
        `update ${table} set read_at = now() - interval '25 hours' where workspace_id = $1`,
        [world.workspaceId],
      );
    }
    await readOldAgain();
    await readOldAgain();
    expect((await waitingJobs(world)).map((job) => job.kind).sort()).toEqual([
      'github.installation',
      'github.repository',
    ]);
    await runJobs(world);
    expect(await pullsOf(key)).toMatchObject([
      { number: fresh.number, state: 'open' },
      { number: pull.number, state: 'merged' },
    ]);
    await readOldAgain();
    expect(await waitingJobs(world)).toEqual([]);
  });

  it("isn't asked again and again about a repository that failed today", async () => {
    const due = async (failed: string) => {
      await asOwner('delete from jobs where workspace_id = $1', [world.workspaceId]);
      await asOwner(
        `insert into jobs (workspace_id, kind, payload, failed_at)
         values ($1, 'github.repository', $2, now() - $3::interval)`,
        [world.workspaceId, { repository: repository.id }, failed],
      );
      await asOwner('update github_repositories set read_at = null where workspace_id = $1', [
        world.workspaceId,
      ]);
      await readOldAgain();
      return (await waitingJobs(world)).length;
    };
    expect(await due('2 hours')).toBe(0);
    expect(await due('25 hours')).toBe(1);
  });
});

describe('the mark on a card', () => {
  const markOf = async (key: string) => {
    const { body } = await world.developer.get(`${world.base}/projects/MED/board`).expect(200);
    const cards = (body as z.infer<typeof board>).columns.flatMap((column) => column.issues);
    return cards.find((card) => card.key === key)!.pullRequests;
  };
  const merged = { state: 'closed', merged: true } as const;
  it.each<[string, Partial<FakePull>[], object | undefined]>([
    ['none', [], undefined],
    ['a draft', [{ draft: true }], { total: 1, merged: 0, state: 'draft' }],
    ['one merged', [merged], { total: 1, merged: 1, state: 'merged' }],
    ['one of two merged', [merged, {}], { total: 2, merged: 1, state: null }],
    ['two merged', [merged, merged], { total: 2, merged: 2, state: null }],
    ['an open and a closed one', [{}, { state: 'closed' }], { total: 1, merged: 0, state: 'open' }],
    [
      'only closed ones',
      [{ state: 'closed' }, { state: 'closed' }],
      { total: 2, merged: 0, state: 'closed' },
    ],
  ])('for %s', async (_name, pulls, mark) => {
    const key = await newIssue();
    await announce(...pulls.map((fields) => github.open(repository, { title: key, ...fields })));
    expect(await markOf(key)).toEqual(mark);
  });
});
