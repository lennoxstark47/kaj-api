import { and, asc, eq, sql } from 'drizzle-orm';
import { database, withWorkspace } from '../../db/client.js';
import { pullRequestCommits, pullRequests } from '../../db/schema.js';
import { addJobOnce } from '../jobs.js';
import { triesJob } from './kinds.js';
import { findSource, inside, withCurrentName, type Work } from './pull-requests.js';
import { readChecks, readReviews, type Try } from './reading.js';
import { githubSettings } from './settings.js';
import { saveTries } from './tries.js';

/*
 * How the earlier commits of a pull request did, read once. It is for pull requests from before Kaj
 * counted tries, and for those it first saw when they already had several commits. Commits that were
 * rewritten away before that are unknown, because GitHub doesn't list them.
 */

/** The job for one pull request. */
export async function refreshTries(
  job: Work,
  { repository, number }: { repository: number; number: number },
) {
  if (!githubSettings()) return;
  const source = await inside(job, (tx) => findSource(tx, repository));
  if (!source) return;
  await withCurrentName(job, source, async (current) => {
    const one = and(eq(pullRequests.repositoryId, current.id), eq(pullRequests.number, number));
    const commits = await inside(job, (tx) =>
      tx
        .select({ sha: pullRequestCommits.sha })
        .from(pullRequestCommits)
        .innerJoin(pullRequests, eq(pullRequests.id, pullRequestCommits.pullRequestId))
        .where(one)
        .orderBy(asc(pullRequestCommits.position)),
    );
    const readAt = new Date();
    const tries: Try[] = [];
    // One after another, because GitHub asks for no more than that.
    for (const { sha } of commits) tries.push(...(await readChecks(current, sha)).tries);
    tries.push(...(await readReviews(current, number, false)).tries);
    await inside(job, async (tx) => {
      const [pull] = await tx
        .update(pullRequests)
        .set({ triesReadAt: readAt })
        .where(one)
        .returning({ id: pullRequests.id });
      if (pull) await saveTries(tx, { ...pull, workspaceId: job.workspaceId }, tries);
    });
  });
}

/** Plans the reading of what was never read, a part of it every hour. */
export async function planPastTries() {
  const { rows } = await database().execute<{
    workspace_id: string;
    repository: string;
    number: number;
  }>(sql`select * from github_tries_due()`);
  for (const { workspace_id: workspaceId, repository, number } of rows) {
    await withWorkspace({ workspaceId, userId: null }, (tx) =>
      addJobOnce(tx, workspaceId, triesJob, { repository: Number(repository), number }),
    );
  }
  return rows.length;
}
