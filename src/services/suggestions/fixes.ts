import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Tx } from '../../db/client.js';
import {
  activity,
  comments,
  issuePullRequests,
  projectRepositories,
  pullRequestCommits,
  pullRequests,
  pullRequestTries,
  statuses,
} from '../../db/schema.js';

/*
 * How often a finished issue had to be fixed. With pull requests it is every commit whose tests
 * failed, or that a reviewer wanted changed, and that a newer commit followed. Without results from
 * GitHub it is every move back to an earlier status.
 */

export type FixReason = 'tests' | 'review' | 'moved';
export type Fix = {
  reason: FixReason;
  /** When it went wrong, and when the next attempt was there, if that is known. */
  at: Date;
  until: Date | null;
  /** The message of the commit that followed. */
  message: string | null;
};

type Commit = { sha: string; message: string; at: Date };
export type TriedPull = {
  repositoryId: string;
  state: 'draft' | 'open' | 'merged' | 'closed';
  headCommit: string;
  /** Oldest first, as they are in the branch now. */
  commits: Commit[];
  tries: { commit: string; result: 'passed' | 'failed' | 'changes'; at: Date }[];
};

/** The commit that came after this one, or nothing when it was the last. */
function commitAfter(
  pull: TriedPull,
  { commit, at }: TriedPull['tries'][number],
  all: TriedPull[],
) {
  const place = pull.commits.findIndex((one) => one.sha === commit);
  if (commit !== pull.headCommit) {
    // One that was rewritten away has no place in the branch, so the times decide.
    const next = place >= 0 ? pull.commits[place + 1] : pull.commits.find((one) => one.at > at);
    return next ?? pull.commits.at(-1) ?? null;
  }
  // The last commit of a pull request that was given up can be put right in another one. Not of one
  // in another repository, which is more likely the other half of the work.
  if (pull.state !== 'closed') return null;
  const later = all
    .filter((other) => other !== pull && other.repositoryId === pull.repositoryId)
    .flatMap((other) => other.commits)
    .filter((one) => one.sha !== commit && one.at > at)
    .sort((a, b) => +a.at - +b.at);
  return later[0] ?? null;
}

/** Empty when GitHub never said how any of them did, which is not the same as doing well. */
export function fixesInPulls(pulls: TriedPull[]): Fix[] | null {
  if (pulls.every((pull) => pull.tries.length === 0)) return null;
  const fixes = new Map<string, Fix>();
  for (const pull of pulls) {
    for (const one of pull.tries) {
      // The same commit can be in two pull requests, and was still fixed once.
      if (one.result === 'passed' || fixes.has(one.commit)) continue;
      const next = commitAfter(pull, one, pulls);
      if (!next) continue;
      fixes.set(one.commit, {
        reason: one.result === 'failed' ? 'tests' : 'review',
        at: one.at,
        until: next.at,
        message: next.message,
      });
    }
  }
  return [...fixes.values()].sort((a, b) => +a.at - +b.at);
}

type Move = { from: string; to: string; at: Date };
/** Order holds the ids of the project's statuses. A status that was removed has no place in it. */
export function fixesInMoves(moves: Move[], order: string[]): Fix[] {
  return moves.flatMap(({ from, to, at }, index) => {
    const [before, after] = [order.indexOf(from), order.indexOf(to)];
    if (before < 0 || after < 0 || after >= before) return [];
    const until = moves[index + 1]?.at ?? null;
    return [{ reason: 'moved' as const, at, until, message: null }];
  });
}

/** merged: its pull request was merged, and GitHub told how it went. */
export type History = { fixes: Fix[]; merged: boolean };

/** The fixes of each of these issues, which are all in one project. */
export async function readFixes(tx: Tx, projectId: string, issueIds: string[]) {
  const found = new Map<string, History>();
  if (issueIds.length === 0) return found;
  const links = await tx
    .select({
      issueId: issuePullRequests.issueId,
      id: pullRequests.id,
      repositoryId: pullRequests.repositoryId,
      state: pullRequests.state,
      headCommit: pullRequests.headCommit,
    })
    .from(issuePullRequests)
    .innerJoin(pullRequests, eq(pullRequests.id, issuePullRequests.pullRequestId))
    // As everywhere, pull requests are hidden while the project doesn't use their repository.
    .innerJoin(
      projectRepositories,
      and(
        eq(projectRepositories.repositoryId, pullRequests.repositoryId),
        eq(projectRepositories.projectId, projectId),
      ),
    )
    .where(
      and(
        inArray(issuePullRequests.issueId, issueIds),
        eq(issuePullRequests.removedByHand, false),
        // Anyone can open one from a fork with a key in its title, and it would count against someone.
        eq(pullRequests.fromFork, false),
      ),
    )
    .orderBy(asc(pullRequests.openedAt), asc(pullRequests.id));
  const pullIds = [...new Set(links.map((link) => link.id))];
  const [commits, tries] =
    pullIds.length === 0
      ? [[], []]
      : [
          await tx
            .select({
              pullId: pullRequestCommits.pullRequestId,
              sha: pullRequestCommits.sha,
              message: pullRequestCommits.message,
              at: pullRequestCommits.committedAt,
            })
            .from(pullRequestCommits)
            .where(inArray(pullRequestCommits.pullRequestId, pullIds))
            .orderBy(asc(pullRequestCommits.position)),
          await tx
            .select({
              pullId: pullRequestTries.pullRequestId,
              commit: pullRequestTries.commit,
              result: pullRequestTries.result,
              at: pullRequestTries.happenedAt,
            })
            .from(pullRequestTries)
            .where(inArray(pullRequestTries.pullRequestId, pullIds))
            .orderBy(asc(pullRequestTries.happenedAt)),
        ];
  const withoutResults: string[] = [];
  for (const issueId of issueIds) {
    const pulls = links
      .filter((link) => link.issueId === issueId)
      .map((link) => ({
        ...link,
        commits: commits.filter((one) => one.pullId === link.id),
        tries: tries.filter((one) => one.pullId === link.id),
      }));
    const fixes = fixesInPulls(pulls);
    const merged = pulls.some((pull) => pull.state === 'merged');
    if (fixes) found.set(issueId, { fixes, merged });
    else withoutResults.push(issueId);
  }
  if (withoutResults.length === 0) return found;

  const order = await tx
    .select({ id: statuses.id })
    .from(statuses)
    .where(eq(statuses.projectId, projectId))
    .orderBy(asc(statuses.position));
  const moves = await tx
    .select({
      issueId: activity.issueId,
      from: sql<string>`${activity.oldValue}->>'id'`,
      to: sql<string>`${activity.newValue}->>'id'`,
      at: activity.createdAt,
    })
    .from(activity)
    .where(
      and(
        inArray(activity.issueId, withoutResults),
        eq(activity.action, 'issue.updated'),
        eq(activity.field, 'status'),
      ),
    )
    .orderBy(asc(activity.createdAt), asc(activity.id));
  for (const issueId of withoutResults) {
    const own = moves.filter((move) => move.issueId === issueId);
    const fixes = fixesInMoves(
      own,
      order.map((status) => status.id),
    );
    found.set(issueId, { fixes, merged: false });
  }
  return found;
}

export type Mistake = { text: string; from: 'comment' | 'commit' };
const longest = 200;
/** The first paragraph, cut where it gets long. The words stay as they were written. */
function quote(text: string) {
  const start = text
    .trim()
    .split(/\n\s*\n/, 1)[0]!
    .replace(/\s+/g, ' ');
  const letters = Array.from(start);
  return letters.length <= longest
    ? start
    : `${letters
        .slice(0, longest - 1)
        .join('')
        .trimEnd()}…`;
}

/**
 * What people wrote when it went wrong: the first comment between the failure and the next attempt,
 * or else the message of the commit that followed.
 */
export async function readMistakes(tx: Tx, histories: Map<string, History>) {
  const mistakes = new Map<string, Mistake[]>();
  const ids = [...histories].filter(([, { fixes }]) => fixes.length > 0).map(([id]) => id);
  if (ids.length === 0) return mistakes;
  const written = await tx
    .select({ issueId: comments.issueId, body: comments.body, at: comments.createdAt })
    .from(comments)
    .where(
      and(
        inArray(comments.issueId, ids),
        isNull(comments.deletedAt),
        // What a rule writes is the same every time, and explains nothing.
        isNull(comments.automationRuleId),
      ),
    )
    .orderBy(asc(comments.createdAt), asc(comments.id));
  for (const id of ids) {
    const said = histories.get(id)!.fixes.flatMap(({ at, until, message }): Mistake[] => {
      const comment = written.find(
        (one) => one.issueId === id && one.at >= at && (until === null || one.at <= until),
      );
      if (comment) return [{ text: quote(comment.body), from: 'comment' }];
      // GitHub writes the message of a merge itself, so it says nothing about what was wrong.
      if (!message?.trim() || /^Merge (branch|pull request|remote-tracking) /.test(message))
        return [];
      return [{ text: quote(message), from: 'commit' }];
    });
    mistakes.set(
      id,
      said.filter((one, index) => said.findIndex((other) => other.text === one.text) === index),
    );
  }
  return mistakes;
}
