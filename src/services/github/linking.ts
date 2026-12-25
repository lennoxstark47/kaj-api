import { and, eq, isNull, sql } from 'drizzle-orm';
import { withWorkspace, type Tx } from '../../db/client.js';
import {
  githubRepositories,
  issuePullRequests,
  issues,
  projectRepositories,
  pullRequests,
} from '../../db/schema.js';
import { record } from '../activity.js';
import type { Ctx } from '../context.js';
import { conflict, invalid, notFound } from '../errors.js';
import { describeIssue } from '../issue-views.js';
import { openForChange, requireCurrent } from '../issues.js';
import { requirePermission } from '../permissions.js';
import { whileWaiting } from './api.js';
import { findSource, inHistory, mostIssues, readAndSave } from './pull-requests.js';
import { githubSettings } from './settings.js';

/* Links that a person makes or removes. They count for more than the keys in a pull request. */

/** The repository and number in the address of a pull request. The address itself is never opened. */
export function readAddress(text: string, github: string) {
  if (!URL.canParse(text)) return null;
  const { host, pathname } = new URL(text);
  const match = /^\/([^/]+\/[^/]+)\/pull\/([1-9]\d{0,8})(?:\/|$)/.exec(pathname);
  if (host !== new URL(github).host || !match) return null;
  return { repository: match[1]!.toLowerCase(), number: Number(match[2]) };
}

async function openForLinks(tx: Tx, ctx: Ctx, key: string) {
  const opened = await openForChange(tx, ctx, key);
  requirePermission(ctx, 'development.view', opened.project);
  await requireCurrent(tx, ctx, opened, undefined);
  return opened;
}

const inProject = (projectId: string) =>
  and(
    eq(projectRepositories.repositoryId, githubRepositories.id),
    eq(projectRepositories.projectId, projectId),
  );

/** Locks a pull request whose repository the project uses. The project is locked already. */
async function lockPull(tx: Tx, projectId: string, id: string) {
  const [pull] = await tx
    .select({
      number: pullRequests.number,
      title: pullRequests.title,
      repository: githubRepositories.name,
    })
    .from(pullRequests)
    .innerJoin(githubRepositories, eq(githubRepositories.id, pullRequests.repositoryId))
    .innerJoin(projectRepositories, inProject(projectId))
    .where(eq(pullRequests.id, id))
    .for('no key update', { of: pullRequests });
  return pull;
}

/** One message for every reason, so it doesn't say which repositories other projects use. */
const notRead = (projectKey: string) =>
  invalid({
    url: `Kaj doesn't read that repository for ${projectKey}. A workspace admin can choose it in Workspace settings, under GitHub.`,
  });

export async function linkPullRequest(ctx: Ctx, key: string, address: string) {
  const { source, number } = await withWorkspace(ctx, async (tx) => {
    const { project } = await openForLinks(tx, ctx, key);
    const settings = githubSettings();
    if (!settings) throw conflict('github_off', "GitHub isn't set up on this Kaj server.");
    const wanted = readAddress(address, settings.url);
    if (!wanted) {
      throw invalid({
        url: `Paste the address of a pull request, such as ${settings.url}/shebok-health/web-shop/pull/341.`,
      });
    }
    const [repository] = await tx
      .select({ githubId: githubRepositories.githubId })
      .from(githubRepositories)
      .innerJoin(projectRepositories, inProject(project.id))
      .where(
        and(
          sql`lower(${githubRepositories.name}) = ${wanted.repository}`,
          isNull(githubRepositories.removedAt),
        ),
      )
      .limit(1);
    const source = repository && (await findSource(tx, repository.githubId));
    if (!source) throw notRead(project.key);
    return { source, number: wanted.number };
  });
  // Outside a transaction, because GitHub can take seconds.
  const work = { id: ctx.requestId, workspaceId: ctx.workspaceId };
  const id = await whileWaiting(() => readAndSave(work, source, number));
  if (!id) throw invalid({ url: 'There is no such pull request on GitHub.' });

  return withWorkspace(ctx, async (tx) => {
    const { project, issue } = await openForLinks(tx, ctx, key);
    const pull = await lockPull(tx, project.id, id);
    if (!pull) throw notRead(project.key);
    const links = await tx
      .select({ issueId: issuePullRequests.issueId })
      .from(issuePullRequests)
      .innerJoin(issues, eq(issues.id, issuePullRequests.issueId))
      .innerJoin(
        projectRepositories,
        and(
          eq(projectRepositories.repositoryId, source.id),
          eq(projectRepositories.projectId, issues.projectId),
        ),
      )
      .where(
        and(eq(issuePullRequests.pullRequestId, id), eq(issuePullRequests.removedByHand, false)),
      );
    const shown = links.some((link) => link.issueId === issue.id);
    if (!shown && links.length >= mostIssues) {
      throw conflict(
        'too_many_issues',
        `This pull request is already linked to ${mostIssues} issues, which is the most.`,
      );
    }
    await tx
      .insert(issuePullRequests)
      .values({
        workspaceId: ctx.workspaceId,
        issueId: issue.id,
        pullRequestId: id,
        addedByHand: true,
      })
      .onConflictDoUpdate({
        target: [issuePullRequests.issueId, issuePullRequests.pullRequestId],
        set: { addedByHand: true, removedByHand: false },
      });
    if (!shown) {
      await record(tx, ctx, {
        projectId: project.id,
        issueId: issue.id,
        action: 'development.linked',
        newValue: inHistory(pull.repository, pull.number, pull.title),
      });
    }
    return describeIssue(tx, ctx, project, issue.id);
  });
}

/** The link is hidden and not deleted, or the key in the pull request would bring it back. */
export async function unlinkPullRequest(ctx: Ctx, key: string, id: string) {
  await withWorkspace(ctx, async (tx) => {
    const { project, issue } = await openForLinks(tx, ctx, key);
    const pull = await lockPull(tx, project.id, id);
    if (!pull) throw notFound('This pull request');
    const removed = await tx
      .update(issuePullRequests)
      .set({ addedByHand: false, removedByHand: true })
      .where(
        and(
          eq(issuePullRequests.issueId, issue.id),
          eq(issuePullRequests.pullRequestId, id),
          eq(issuePullRequests.removedByHand, false),
        ),
      )
      .returning({ id: issuePullRequests.id });
    if (removed.length === 0) throw notFound('This pull request');
    await record(tx, ctx, {
      projectId: project.id,
      issueId: issue.id,
      action: 'development.unlinked',
      oldValue: inHistory(pull.repository, pull.number, pull.title),
    });
  });
}
