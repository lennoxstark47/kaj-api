import { and, asc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { database, withWorkspace, type Tx } from '../../db/client.js';
import {
  githubInstallations,
  githubRepositories,
  issuePullRequests,
  issues,
  jobs,
  projectRepositories,
  projects,
  pullRequestCommits,
  pullRequests,
} from '../../db/schema.js';
import { record } from '../activity.js';
import { notice } from '../automation/events.js';
import { addJobOnce, WaitUntil, type Job } from '../jobs.js';
import { refreshInstallation } from './installations.js';
import { findKeys } from './keys.js';
import { installationJob, pullRequestJob, repositoryJob } from './kinds.js';
import {
  readChecks,
  readCommits,
  readOpenPulls,
  readPull,
  readReviews,
  Moved,
  type Repository,
} from './reading.js';
import { githubSettings } from './settings.js';
import { saveTries } from './tries.js';

/*
 * Keeping pull requests as they are on GitHub, and linking them to the issues they name. GitHub is
 * always asked first and the answer saved afterwards, because a transaction must not wait for it.
 */

export const mostIssues = 10;
export type Work = Pick<Job, 'id' | 'workspaceId'>;

export const inside = <T>({ workspaceId }: Work, fn: (tx: Tx) => Promise<T>) =>
  withWorkspace({ workspaceId, userId: null }, fn);

/** A repository that can be read and that a project uses. */
export type Source = Repository & {
  id: string;
  workspaceId: string;
  installationRow: string;
  connectedBy: string;
  projects: { id: string; key: string }[];
};

export async function findSource(tx: Tx, githubId: number): Promise<Source | null> {
  const [row] = await tx
    .select({
      id: githubRepositories.id,
      workspaceId: githubRepositories.workspaceId,
      githubId: githubRepositories.githubId,
      name: githubRepositories.name,
      installation: githubInstallations.installationId,
      installationRow: githubInstallations.id,
      connectedBy: githubInstallations.connectedBy,
    })
    .from(githubRepositories)
    .innerJoin(
      githubInstallations,
      eq(githubInstallations.id, githubRepositories.githubInstallationId),
    )
    .where(
      and(
        eq(githubRepositories.githubId, githubId),
        isNull(githubRepositories.removedAt),
        isNull(githubInstallations.removedAt),
        isNull(githubInstallations.suspendedAt),
      ),
    );
  if (!row) return null;
  const using = await tx
    .select({ id: projects.id, key: projects.key })
    .from(projectRepositories)
    .innerJoin(projects, eq(projects.id, projectRepositories.projectId))
    .where(eq(projectRepositories.repositoryId, row.id));
  return using.length > 0 ? { ...row, projects: using } : null;
}

/** Tries once more with the new name, if the repository was renamed. Empty when it is gone. */
export async function withCurrentName<T>(
  work: Work,
  source: Source,
  read: (source: Source) => Promise<T>,
): Promise<T | null> {
  try {
    return await read(source);
  } catch (error) {
    if (!(error instanceof Moved)) throw error;
    await refreshInstallation(work, source.installation);
    const again = await inside(work, (tx) => findSource(tx, source.githubId));
    if (!again) return null;
    if (again.name === source.name) throw error;
    return read(again);
  }
}

/** The issues that a pull request names, in projects that use its repository. */
async function matchIssues(tx: Tx, source: Source, texts: (string | null)[]) {
  const keys = findKeys(
    texts,
    source.projects.map((project) => project.key),
  );
  if (keys.length === 0) return [];
  const idOf = new Map(source.projects.map((project) => [project.key, project.id]));
  // A description has room for thousands of keys, and only the first few can count.
  const near = keys.slice(0, 200);
  const rows = await tx
    .select({ id: issues.id, projectId: issues.projectId, number: issues.number })
    .from(issues)
    .where(
      or(
        ...near.map((key) =>
          and(eq(issues.projectId, idOf.get(key.project)!), eq(issues.number, key.number)),
        ),
      ),
    );
  return near.flatMap(
    (key) =>
      rows.find((row) => row.projectId === idOf.get(key.project) && row.number === key.number) ??
      [],
  );
}

/** Everything about one pull request, or nothing when it isn't there. */
async function readAll(source: Source, number: number) {
  const readAt = new Date();
  const pull = await readPull(source, number);
  if (!pull) return null;
  return {
    source,
    pull,
    readAt,
    /** Only asked for when the pull request belongs to an issue. */
    more: async () => {
      const [commits, reviews] = await Promise.all([
        readCommits(source, number),
        readReviews(source, number, pull.reviewAsked),
      ]);
      const checksReadAt = new Date();
      const { checks, tries } = await readChecks(source, pull.values.headCommit);
      const { review } = reviews;
      return { commits, review, checks, checksReadAt, tries: [...tries, ...reviews.tries] };
    },
  };
}
type Read = NonNullable<Awaited<ReturnType<typeof readAll>>>;

/** For someone who links one by hand, whatever keys it has. Empty when it isn't there. */
export const readAndSave = (work: Work, source: Source, number: number) =>
  withCurrentName(work, source, async (current) => {
    const read = await readAll(current, number);
    if (!read) return null;
    const details = await read.more();
    return inside(work, (tx) => savePull(tx, work, read, details));
  });

/** What history says about a pull request. The title is as it was then. */
export const inHistory = (repository: string, number: number, title: string) => ({
  pullRequest: { repository, number, title },
});

/**
 * Saves an answer, unless a newer one is there. Updates links and history in the same transaction.
 * It locks projects before the pull request, in the order that every other change uses, so that two
 * changes never wait for each other. Empty when no project uses the repository any more.
 */
async function savePull(
  tx: Tx,
  work: Work,
  { source: asked, pull, readAt }: Pick<Read, 'source' | 'pull' | 'readAt'>,
  { commits, review, checks, checksReadAt, tries }: Awaited<ReturnType<Read['more']>>,
) {
  const known = asked.projects.map((project) => project.id);
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(inArray(projects.id, known))
    .orderBy(asc(projects.key))
    .for('key share');
  // An admin may have changed which projects use it while GitHub was asked.
  const found = await findSource(tx, asked.githubId);
  const using = found?.projects.filter((project) => known.includes(project.id)) ?? [];
  if (!found || using.length === 0) return null;
  const source: Source = { ...found, projects: using };
  const values = { ...pull.values, review, checks, readAt, checksReadAt };
  const one = and(eq(pullRequests.repositoryId, source.id), eq(pullRequests.number, pull.number));
  const [added] = await tx
    .insert(pullRequests)
    .values({
      workspaceId: source.workspaceId,
      repositoryId: source.id,
      number: pull.number,
      ...values,
      // With one commit there is nothing earlier to ask about. Otherwise past-tries.ts does, later.
      triesReadAt: pull.values.commitCount > 1 ? null : readAt,
    })
    .onConflictDoNothing()
    .returning();
  let before: typeof added;
  if (!added) {
    // Not "for update": a link made by hand refers to this row, and would wait for us in a circle.
    [before] = await tx.select().from(pullRequests).where(one).for('no key update');
    if (before!.readAt > readAt || before!.githubUpdatedAt > pull.values.githubUpdatedAt) {
      return before!.id;
    }
    const { openedAt: _never, ...changing } = values;
    const newerChecks =
      before!.headCommit === values.headCommit && before!.checksReadAt > checksReadAt;
    await tx
      .update(pullRequests)
      .set({
        ...changing,
        ...(newerChecks ? { checks: before!.checks, checksReadAt: before!.checksReadAt } : {}),
      })
      .where(one);
    await tx.delete(pullRequestCommits).where(eq(pullRequestCommits.pullRequestId, before!.id));
  }
  const id = (added ?? before!).id;
  if (commits.length > 0) {
    await tx.insert(pullRequestCommits).values(
      commits.map((commit, position) => ({
        workspaceId: source.workspaceId,
        pullRequestId: id,
        position,
        ...commit,
      })),
    );
  }
  await saveTries(tx, { id, workspaceId: source.workspaceId }, tries);

  const about = inHistory(source.name, pull.number, pull.values.title);
  const note = (issue: { issueId: string; projectId: string }, action: string, gone = false) =>
    record(
      tx,
      {
        workspaceId: source.workspaceId,
        userId: source.connectedBy,
        accessTokenId: null,
        requestId: work.id,
      },
      {
        ...issue,
        action: `development.${action}`,
        githubInstallationId: source.installationRow,
        ...(gone ? { oldValue: about } : { newValue: about }),
      },
    );
  /** Rules answer what happened on GitHub, not what a person links by hand. */
  type Started = 'pull_opened' | 'pull_merged' | 'pull_closed' | 'checks_failed';
  const start = (issue: { issueId: string; projectId: string }, kind: Started, event?: string) =>
    notice(
      tx,
      source,
      issue.projectId,
      [{ issue: issue.issueId, kind, pull: id, ...(event ? { event } : { first: 1 }) }],
      pull.values,
    );
  const { stayed, linked, unlinked } = await updateLinks(tx, source, id, pull.texts);
  const isOpen = pull.values.state === 'open' || pull.values.state === 'draft';
  for (const issue of linked) {
    await note(issue, 'linked');
    // One that was opened and merged while Kaj was away is only merged: "opened" is over.
    if (pull.values.state === 'merged') await start(issue, 'pull_merged');
    if (isOpen) await start(issue, 'pull_opened');
    if (isOpen && checks === 'failed') await start(issue, 'checks_failed');
  }
  for (const issue of unlinked) await note(issue, 'unlinked', true);
  const now = pull.values.state;
  if (before && before.state !== now) {
    const wasOver = before.state === 'merged' || before.state === 'closed';
    const action = now === 'merged' || now === 'closed' ? now : wasOver ? 'reopened' : null;
    for (const issue of action ? stayed : []) {
      const event = await note(issue, action!);
      await start(
        issue,
        action === 'merged' ? 'pull_merged' : action === 'closed' ? 'pull_closed' : 'pull_opened',
        event,
      );
    }
  }
  if (before && isOpen && failsNow(before, { ...pull.values, checks })) {
    for (const issue of stayed) await start(issue, 'checks_failed', crypto.randomUUID());
  }
  return id;
}

/** Its checks failed since the last time, or failed again after a new commit. */
const failsNow = (
  before: { checks: string; headCommit: string },
  now: { checks: string; headCommit: string },
) =>
  now.checks === 'failed' && (before.checks !== 'failed' || before.headCommit !== now.headCommit);

/** Makes the links fit the keys. Those that a person added or removed stay as they are. */
async function updateLinks(tx: Tx, source: Source, id: string, texts: (string | null)[]) {
  const using = source.projects.map((project) => project.id);
  const existing = await tx
    .select({
      issueId: issuePullRequests.issueId,
      projectId: issues.projectId,
      addedByHand: issuePullRequests.addedByHand,
      removedByHand: issuePullRequests.removedByHand,
    })
    .from(issuePullRequests)
    .innerJoin(issues, eq(issues.id, issuePullRequests.issueId))
    // Of a project that doesn't use the repository now, nothing changes. Its links are hidden.
    .where(and(eq(issuePullRequests.pullRequestId, id), inArray(issues.projectId, using)));
  const byHand = existing.filter((link) => link.addedByHand || link.removedByHand);
  const room = mostIssues - existing.filter((link) => link.addedByHand).length;
  const named = (await matchIssues(tx, source, texts))
    .filter((issue) => !byHand.some((link) => link.issueId === issue.id))
    .slice(0, Math.max(0, room));
  const has = (issueId: string) => existing.some((link) => link.issueId === issueId);
  const linked = named
    .filter((issue) => !has(issue.id))
    .map((issue) => ({ issueId: issue.id, projectId: issue.projectId }));
  const unlinked = existing
    .filter((link) => !link.addedByHand && !link.removedByHand)
    .filter((link) => !named.some((issue) => issue.id === link.issueId))
    .map(({ issueId, projectId }) => ({ issueId, projectId }));
  if (linked.length > 0) {
    await tx.insert(issuePullRequests).values(
      linked.map(({ issueId }) => ({
        workspaceId: source.workspaceId,
        issueId,
        pullRequestId: id,
      })),
    );
  }
  if (unlinked.length > 0) {
    await tx.delete(issuePullRequests).where(
      and(
        eq(issuePullRequests.pullRequestId, id),
        inArray(
          issuePullRequests.issueId,
          unlinked.map((link) => link.issueId),
        ),
      ),
    );
  }
  const stayed = existing
    .filter((link) => !link.removedByHand)
    .filter((link) => !unlinked.some((one) => one.issueId === link.issueId))
    .map(({ issueId, projectId }) => ({ issueId, projectId }));
  return { stayed, linked, unlinked };
}

/** The job after a message about a pull request or its reviews. */
export async function refreshPullRequest(
  job: Work,
  { repository, number }: { repository: number; number: number },
) {
  if (!githubSettings()) return;
  const source = await inside(job, (tx) => findSource(tx, repository));
  if (!source) return;
  await withCurrentName(job, source, async (current) => {
    const read = await readAll(current, number);
    if (!read) return;
    const matters = await inside(job, async (tx) => {
      const known = await tx.$count(
        pullRequests,
        and(eq(pullRequests.repositoryId, current.id), eq(pullRequests.number, number)),
      );
      return known > 0 || (await matchIssues(tx, current, read.pull.texts)).length > 0;
    });
    if (!matters) return;
    const details = await read.more();
    await inside(job, (tx) => savePull(tx, job, read, details));
  });
}

const linkedIssues = (tx: Tx, source: Source, pullId: string) =>
  tx
    .select({ issueId: issues.id, projectId: issues.projectId })
    .from(issuePullRequests)
    .innerJoin(issues, eq(issues.id, issuePullRequests.issueId))
    .where(
      and(
        eq(issuePullRequests.pullRequestId, pullId),
        eq(issuePullRequests.removedByHand, false),
        inArray(
          issues.projectId,
          source.projects.map((project) => project.id),
        ),
      ),
    );

/**
 * The job after a message about checks. They change often, so nothing else is asked for. Those of an
 * earlier commit change nothing that people see, but they are a try.
 */
export async function refreshChecks(
  job: Work,
  { repository, commit }: { repository: number; commit: string },
) {
  if (!githubSettings()) return;
  const source = await inside(job, (tx) => findSource(tx, repository));
  if (!source) return;
  const ending = and(eq(pullRequests.repositoryId, source.id), eq(pullRequests.headCommit, commit));
  const containing = and(
    eq(pullRequests.repositoryId, source.id),
    sql`exists (select 1 from pull_request_commits c
      where c.pull_request_id = ${pullRequests}.id and c.sha = ${commit})`,
  );
  const waiting = await inside(job, async (tx) => {
    if ((await tx.$count(pullRequests, or(ending, containing))) > 0) return null;
    // Perhaps the pull request itself is being read just now. Then this result must not get lost.
    const reading = await tx.$count(
      jobs,
      and(
        eq(jobs.kind, pullRequestJob.name),
        sql`${jobs.payload}->>'repository' = ${String(repository)}`,
        isNull(jobs.finishedAt),
        isNull(jobs.failedAt),
        // One that hasn't begun will read the checks itself.
        sql`${jobs.takenUntil} > now()`,
      ),
    );
    return reading > 0 ? 'reading' : 'nothing';
  });
  if (waiting === 'nothing') return;
  if (waiting === 'reading') throw new WaitUntil(new Date(Date.now() + 10_000));
  await withCurrentName(job, source, async (current) => {
    const checksReadAt = new Date();
    const { checks, tries } = await readChecks(current, commit);
    await inside(job, async (tx) => {
      const known = await tx
        .select({ id: pullRequests.id, workspaceId: pullRequests.workspaceId })
        .from(pullRequests)
        .where(or(ending, containing));
      for (const pull of known) await saveTries(tx, pull, tries);
      const older = and(ending, lt(pullRequests.checksReadAt, checksReadAt));
      const before = await tx.select().from(pullRequests).where(older).for('no key update');
      await tx.update(pullRequests).set({ checks, checksReadAt }).where(older);
      for (const pull of before) {
        const isOpen = pull.state === 'open' || pull.state === 'draft';
        if (!isOpen || !failsNow(pull, { ...pull, checks })) continue;
        for (const { issueId, projectId } of await linkedIssues(tx, current, pull.id)) {
          await notice(
            tx,
            current,
            projectId,
            [{ issue: issueId, kind: 'checks_failed', pull: pull.id }],
            pull,
          );
        }
      }
    });
  });
}

/**
 * The job for a repository that a project starts to use, that can be read again, or that wasn't read
 * for a day. It finds open pull requests that name an issue, and those Kaj still believes are open.
 */
export async function refreshRepository(job: Work, { repository }: { repository: number }) {
  if (!githubSettings()) return;
  const source = await inside(job, (tx) => findSource(tx, repository));
  if (!source) return;
  const readAt = new Date();
  const open = await withCurrentName(job, source, readOpenPulls);
  if (!open) return;
  await inside(job, async (tx) => {
    const believed = await tx
      .select({ number: pullRequests.number })
      .from(pullRequests)
      .where(
        and(
          eq(pullRequests.repositoryId, source.id),
          inArray(pullRequests.state, ['draft', 'open']),
        ),
      );
    const keys = source.projects.map((project) => project.key);
    const numbers = new Set([
      ...open.filter((pull) => findKeys(pull.texts, keys).length > 0).map((pull) => pull.number),
      ...believed.map((pull) => pull.number),
    ]);
    for (const number of numbers) {
      await addJobOnce(tx, job.workspaceId, pullRequestJob, { repository, number });
    }
    await tx.update(githubRepositories).set({ readAt }).where(eq(githubRepositories.id, source.id));
  });
}

/** Reads what wasn't read for a day, so that a message that got lost for good does no lasting harm. */
export async function readOldAgain() {
  const { rows } = await database().execute<{
    workspace_id: string;
    installation: string;
    repository: string | null;
  }>(sql`select * from github_due()`);
  for (const { workspace_id, installation, repository } of rows) {
    await withWorkspace({ workspaceId: workspace_id, userId: null }, (tx) =>
      repository === null
        ? addJobOnce(tx, workspace_id, installationJob, { installation: Number(installation) })
        : addJobOnce(tx, workspace_id, repositoryJob, { repository: Number(repository) }),
    );
  }
  return rows.length;
}
