import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { config } from '../../config.js';
import type { Tx } from '../../db/client.js';
import {
  githubInstallations,
  githubRepositories,
  issuePullRequests,
  projectRepositories,
  pullRequestCommits,
  pullRequests,
} from '../../db/schema.js';
import type { Ctx } from '../context.js';
import { can, type ProjectAccess } from '../permissions.js';
import { githubSettings } from './settings.js';

/*
 * What people see of pull requests. Nobody without development.view gets even an empty list, so that
 * a viewer can't tell whether there are any. Links show only while the project uses the repository.
 */

type Project = ProjectAccess & { id: string };

/** In a public repository anyone can open pull requests with a key in the title. */
const mostShown = 50;

const usedBy = (projectId: string) =>
  and(
    eq(projectRepositories.repositoryId, pullRequests.repositoryId),
    eq(projectRepositories.projectId, projectId),
  );

/** Whether the project uses a repository that Kaj can read now. */
async function readsAny(tx: Tx, projectId: string) {
  const found = await tx
    .select({ id: projectRepositories.id })
    .from(projectRepositories)
    .innerJoin(githubRepositories, eq(githubRepositories.id, projectRepositories.repositoryId))
    .where(and(eq(projectRepositories.projectId, projectId), isNull(githubRepositories.removedAt)))
    .limit(1);
  return found.length > 0;
}

export async function pullsOnIssue(tx: Tx, ctx: Ctx, project: Project, issueId: string) {
  if (!can(ctx, 'development.view', project)) return undefined;
  const rows = await tx
    .select({
      pull: pullRequests,
      repository: githubRepositories.name,
      gone: githubRepositories.removedAt,
      paused: githubInstallations.suspendedAt,
    })
    .from(issuePullRequests)
    .innerJoin(pullRequests, eq(pullRequests.id, issuePullRequests.pullRequestId))
    .innerJoin(projectRepositories, usedBy(project.id))
    .innerJoin(githubRepositories, eq(githubRepositories.id, pullRequests.repositoryId))
    .innerJoin(
      githubInstallations,
      eq(githubInstallations.id, githubRepositories.githubInstallationId),
    )
    .where(and(eq(issuePullRequests.issueId, issueId), eq(issuePullRequests.removedByHand, false)))
    .orderBy(
      sql`${pullRequests.state} in ('draft', 'open') desc`,
      desc(pullRequests.githubUpdatedAt),
      desc(pullRequests.id),
    )
    .limit(mostShown);
  const on = githubSettings() !== null;
  // So that a project without GitHub doesn't get an empty panel on every issue.
  if (rows.length === 0 && !(on && (await readsAny(tx, project.id)))) return undefined;
  const commits = await tx
    .select()
    .from(pullRequestCommits)
    .where(
      inArray(
        pullRequestCommits.pullRequestId,
        rows.map((row) => row.pull.id),
      ),
    )
    .orderBy(desc(pullRequestCommits.position));
  return rows.map(({ pull, repository, gone, paused }) => {
    const own = commits.filter((commit) => commit.pullRequestId === pull.id);
    return {
      id: pull.id,
      repository,
      number: pull.number,
      title: pull.title,
      url: `${config().GITHUB_URL}/${repository}/pull/${pull.number}`,
      branch: pull.branch,
      baseBranch: pull.baseBranch,
      author: pull.author,
      state: pull.state,
      review: pull.review,
      checks: pull.checks,
      fromFork: pull.fromFork,
      updating: on && gone === null && paused === null,
      openedAt: pull.openedAt.toISOString(),
      updatedAt: pull.githubUpdatedAt.toISOString(),
      mergedAt: pull.mergedAt?.toISOString() ?? null,
      closedAt: pull.closedAt?.toISOString() ?? null,
      commits: own.map(({ sha, message, author, committedAt }) => ({
        sha,
        message,
        author,
        at: committedAt.toISOString(),
      })),
      commitCount: Math.max(pull.commitCount, own.length),
    };
  });
}

type State = (typeof pullRequests.$inferSelect)['state'];

/** The mark on cards, by issue. An issue without pull requests isn't in it. */
export async function pullsOnCards(tx: Tx, ctx: Ctx, project: Project, issueIds: string[]) {
  const marks = new Map<string, { total: number; merged: number; state: State | null }>();
  if (issueIds.length === 0 || !can(ctx, 'development.view', project)) return marks;
  const rows = await tx
    .select({
      issueId: issuePullRequests.issueId,
      state: pullRequests.state,
      total: sql<number>`count(*)::int`,
    })
    .from(issuePullRequests)
    .innerJoin(pullRequests, eq(pullRequests.id, issuePullRequests.pullRequestId))
    .innerJoin(projectRepositories, usedBy(project.id))
    .where(
      and(inArray(issuePullRequests.issueId, issueIds), eq(issuePullRequests.removedByHand, false)),
    )
    .groupBy(issuePullRequests.issueId, pullRequests.state);
  for (const issueId of new Set(rows.map((row) => row.issueId))) {
    const all = rows.filter((row) => row.issueId === issueId);
    const kept = all.filter((row) => row.state !== 'closed');
    const counted = kept.length > 0 ? kept : all;
    const total = counted.reduce((sum, row) => sum + row.total, 0);
    marks.set(issueId, {
      total,
      merged: counted.find((row) => row.state === 'merged')?.total ?? 0,
      state: total === 1 || kept.length === 0 ? counted[0]!.state : null,
    });
  }
  return marks;
}
