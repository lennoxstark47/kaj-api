import { z } from 'zod';
import { askAsInstallation, GithubError, readAnswer } from './api.js';

/* Asking GitHub about pull requests, and putting the answers in Kaj's words. */

export type Repository = { githubId: number; name: string; installation: number };

/** The repository isn't at the name that Kaj knows. The name must be read again. */
export class Moved extends Error {
  constructor() {
    super('A repository is not where it was');
  }
}

/** Text from GitHub, on one line, and without what PostgreSQL can't store. */
export const oneLine = (text: string, max = 300) =>
  Array.from(
    text
      .split(/\r?\n/, 1)[0]!
      .replaceAll('\0', '')
      .replace(/\p{Surrogate}/gu, '\uFFFD'),
  )
    .slice(0, max)
    .join('')
    .trim();

const perPage = 100;

async function ask(repository: Repository, what: string, path: string) {
  const name = repository.name.split('/').map(encodeURIComponent).join('/');
  try {
    const response = await askAsInstallation(repository.installation, {
      what,
      path: `/repos/${name}${path}`,
    });
    return await response.json();
  } catch (error) {
    if (error instanceof GithubError && [301, 302, 307, 308].includes(error.status)) {
      throw new Moved();
    }
    throw error;
  }
}

/** Every page, up to a limit. */
async function askForAll<T>(
  repository: Repository,
  what: string,
  path: string,
  { mostPages, read }: { mostPages: number; read: (answer: unknown) => T[] },
) {
  const all: T[] = [];
  for (let page = 1; page <= mostPages; page += 1) {
    const mark = path.includes('?') ? '&' : '?';
    const answer = await ask(repository, what, `${path}${mark}per_page=${perPage}&page=${page}`);
    const found = read(answer);
    all.push(...found);
    if (found.length < perPage) break;
  }
  return all;
}

const somebody = z.object({ login: z.string() }).nullish();
const pullAnswer = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.string(),
  draft: z.boolean().nullish(),
  user: somebody,
  head: z.object({
    ref: z.string(),
    sha: z.string(),
    // Empty when the fork was deleted.
    repo: z.object({ id: z.number() }).nullish(),
  }),
  base: z.object({ ref: z.string(), repo: z.object({ id: z.number() }) }),
  commits: z.number().int(),
  requested_reviewers: z.array(z.unknown()).nullish(),
  requested_teams: z.array(z.unknown()).nullish(),
  created_at: z.coerce.date(),
  updated_at: z.coerce.date(),
  merged_at: z.coerce.date().nullable(),
  closed_at: z.coerce.date().nullable(),
});

/** One pull request, or nothing when it isn't there. */
export async function readPull(repository: Repository, number: number) {
  const what = 'describe a pull request';
  let answer: unknown;
  try {
    answer = await ask(repository, what, `/pulls/${number}`);
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) return null;
    throw error;
  }
  const pull = readAnswer(pullAnswer, answer, what);
  // Another repository has the old name now.
  if (pull.base.repo.id !== repository.githubId) throw new Moved();
  const state = pull.merged_at
    ? ('merged' as const)
    : pull.state === 'closed'
      ? ('closed' as const)
      : pull.draft
        ? ('draft' as const)
        : ('open' as const);
  return {
    number: pull.number,
    /** Where keys are looked for. The description goes no further than this. */
    texts: [pull.head.ref, pull.title, pull.body ?? null],
    reviewAsked: Boolean(pull.requested_reviewers?.length || pull.requested_teams?.length),
    values: {
      title: oneLine(pull.title),
      branch: oneLine(pull.head.ref),
      baseBranch: oneLine(pull.base.ref),
      author: pull.user?.login ?? 'ghost',
      state,
      fromFork: pull.head.repo?.id !== pull.base.repo.id,
      headCommit: pull.head.sha,
      commitCount: pull.commits,
      openedAt: pull.created_at,
      mergedAt: pull.merged_at,
      closedAt: pull.closed_at,
      githubUpdatedAt: pull.updated_at,
    },
  };
}

const openPulls = z.array(
  z.object({
    number: z.number().int(),
    title: z.string(),
    body: z.string().nullish(),
    head: z.object({ ref: z.string() }),
  }),
);

export function readOpenPulls(repository: Repository) {
  const what = 'list pull requests';
  const all = askForAll(repository, what, '/pulls?state=open', {
    mostPages: 50,
    read: (answer) =>
      readAnswer(openPulls, answer, what).map((pull) => ({
        number: pull.number,
        texts: [pull.head.ref, pull.title, pull.body ?? null],
      })),
  });
  return all.catch((error: unknown) => {
    // Without a pull request in the address, only the repository can be missing.
    if (error instanceof GithubError && error.status === 404) throw new Moved();
    throw error;
  });
}

const signature = z
  .object({ name: z.string().nullish(), date: z.coerce.date().nullish() })
  .nullish();
const commits = z.array(
  z.object({
    sha: z.string(),
    commit: z.object({ message: z.string(), author: signature, committer: signature }),
    // GitHub gives an empty object for someone without an account.
    author: z.object({ login: z.string().optional() }).nullish(),
  }),
);

/** Oldest first. GitHub gives at most 250. An email address is never taken. */
export function readCommits(repository: Repository, number: number) {
  const what = 'list the commits of a pull request';
  return askForAll(repository, what, `/pulls/${number}/commits`, {
    mostPages: 3,
    read: (answer) =>
      readAnswer(commits, answer, what).map(({ sha, commit, author }) => ({
        sha,
        message: oneLine(commit.message),
        author: author?.login ?? oneLine(commit.author?.name ?? 'unknown', 100),
        committedAt: commit.committer?.date ?? commit.author?.date ?? new Date(0),
      })),
  });
}

const reviews = z.array(
  z.object({
    user: somebody,
    state: z.string(),
    commit_id: z.string().nullish(),
    submitted_at: z.coerce.date().nullish(),
  }),
);
export type Review = 'none' | 'waiting' | 'approved' | 'changes';
/** How a commit did, and when. */
export type Try = { commit: string; result: 'passed' | 'failed' | 'changes'; at: Date };

/**
 * What each reviewer said last, where a comment alone changes nothing. And every commit that someone
 * wanted changes to, also when they approved a later one.
 */
export async function readReviews(
  repository: Repository,
  number: number,
  asked: boolean,
): Promise<{ review: Review; tries: Try[] }> {
  const what = 'list the reviews of a pull request';
  const all = await askForAll(repository, what, `/pulls/${number}/reviews`, {
    mostPages: 10,
    read: (answer) => readAnswer(reviews, answer, what),
  });
  const last = new Map<string, string>();
  for (const { user, state } of all) {
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) {
      last.set(user?.login ?? '', state);
    }
  }
  const tries = all.flatMap(({ state, commit_id: commit, submitted_at: at }) =>
    state === 'CHANGES_REQUESTED' && commit && at
      ? [{ commit, result: 'changes' as const, at }]
      : [],
  );
  const said = [...last.values()];
  const review = said.includes('CHANGES_REQUESTED')
    ? 'changes'
    : said.includes('APPROVED')
      ? 'approved'
      : asked
        ? 'waiting'
        : 'none';
  return { review, tries };
}

const checkRuns = z.object({
  check_runs: z.array(
    z.object({
      status: z.string(),
      conclusion: z.string().nullable(),
      completed_at: z.coerce.date().nullish(),
    }),
  ),
});
export type Checks = 'none' | 'running' | 'passed' | 'failed';
const fine = ['success', 'neutral', 'skipped'];
/** The tests found something. A run that was cancelled, often by a newer commit, says nothing. */
const wrong = ['failure', 'timed_out', 'startup_failure'];

/** One result for all checks on a commit. A failure counts at once, because waiting won't mend it. */
export async function readChecks(
  repository: Repository,
  commit: string,
): Promise<{ checks: Checks; tries: Try[] }> {
  const readAt = new Date();
  const what = 'list checks';
  const runs = await askForAll(repository, what, `/commits/${commit}/check-runs?filter=latest`, {
    mostPages: 10,
    read: (answer) => readAnswer(checkRuns, answer, what).check_runs,
  });
  if (runs.length === 0) return { checks: 'none', tries: [] };
  const done = runs.filter((run) => run.status === 'completed');
  const times = (some: typeof runs) => some.map((run) => +(run.completed_at ?? readAt));
  const failed = done.filter((run) => wrong.includes(run.conclusion ?? ''));
  if (failed.length > 0) {
    const at = new Date(Math.min(...times(failed)));
    return { checks: 'failed', tries: [{ commit, result: 'failed', at }] };
  }
  if (done.some((run) => !fine.includes(run.conclusion ?? ''))) {
    return { checks: 'failed', tries: [] };
  }
  if (done.length < runs.length) return { checks: 'running', tries: [] };
  const at = new Date(Math.max(...times(done)));
  return { checks: 'passed', tries: [{ commit, result: 'passed', at }] };
}
