import { and, asc, desc, eq, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { catchUp as answer } from '../../contract/index.js';
import { withWorkspace, type Tx } from '../../db/client.js';
import { activity, automationRules, issues, statuses, users } from '../../db/schema.js';
import { aiIsOn } from '../ai/settings.js';
import { showRule } from '../automation/shown.js';
import type { Ctx } from '../context.js';
import { pullsOnIssue } from '../github/pull-views.js';
import { findIssue, type IssueRow } from '../issue-views.js';
import { can } from '../permissions.js';
import type { FoundProject } from '../projects.js';
import { visibleHistory } from '../time-access.js';
import { commentSource, readSaid, unanswered, type Said } from './comments.js';
import { prepareDiscussion } from './discussion.js';

/*
 * "Catch me up", the part made of code: who and what an issue waits for, and its latest changes. No
 * model is asked. Every line names where it comes from. Pull requests are read through pullsOnIssue
 * and history through visibleHistory, so nobody learns here what the issue itself hides from them.
 */

type Waiting = z.input<typeof answer>['waitingFor'][number];

const mostPulls = 5;
const mostQuestions = 3;
const mostChildren = 5;
const mostChanges = 3;

/** "Blocked", "On hold", "Waiting for the client". Not "Unblocked". */
const blocked = /(?<![\p{L}\p{M}])(?:block|on[ -]?hold|waiting|paused|stuck|আটক|অপেক্ষ|স্থগিত)/iu;
export const saysBlocked = (statusName: string) => blocked.test(statusName);

type Pull = NonNullable<Awaited<ReturnType<typeof pullsOnIssue>>>[number];
type PullFacts = Pick<Pull, 'repository' | 'number' | 'state' | 'review' | 'checks' | 'updating'>;

/** What an open pull request waits for. Empty when nothing says so. */
export function pullWaitsFor(pull: PullFacts): Pick<Waiting, 'kind' | 'text'> | null {
  // One that Kaj can't read any more may have been merged long ago.
  if ((pull.state !== 'open' && pull.state !== 'draft') || !pull.updating) return null;
  const name = `${pull.repository.split('/').at(-1)} #${pull.number}`;
  const checks = { running: ' Its checks are still running.', failed: ' Its checks failed.' };
  const also = pull.checks === 'running' || pull.checks === 'failed' ? checks[pull.checks] : '';
  // Nobody has to review a draft yet.
  if (pull.state === 'open') {
    if (pull.review === 'changes') {
      return { kind: 'changes', text: `Changes to ${name}, which a reviewer asked for.${also}` };
    }
    if (pull.review === 'waiting') return { kind: 'review', text: `A review of ${name}.${also}` };
    if (pull.review === 'approved' && !also) {
      return { kind: 'merge', text: `${name} to be merged. It is approved.` };
    }
  }
  if (pull.checks === 'failed') return { kind: 'checks', text: `A fix for ${name}.${also}` };
  if (pull.checks === 'running')
    return { kind: 'checks', text: `The checks of ${name}, which are still running.` };
  return null;
}

const pullOrder = ['changes', 'checks', 'review', 'merge'];

function onPulls(pulls: Pull[]): Waiting[] {
  return pulls
    .flatMap((pull) => {
      const waits = pullWaitsFor(pull);
      const { repository, number, url, updatedAt } = pull;
      const source = { kind: 'pull' as const, repository, number, url, updatedAt };
      return waits ? [{ ...waits, sources: [source] }] : [];
    })
    .sort((a, b) => pullOrder.indexOf(a.kind) - pullOrder.indexOf(b.kind))
    .slice(0, mostPulls);
}

const onAnswers = (said: Said[]): Waiting[] =>
  unanswered(said)
    .slice(0, mostQuestions)
    .map(({ comment, questions }) => {
      const more = questions.length - 1;
      const others = more === 0 ? '' : ` and ${more} more ${more === 1 ? 'question' : 'questions'}`;
      return {
        kind: 'answer',
        text: `An answer to “${questions[0]}”${others}`,
        sources: [commentSource(comment)],
      };
    });

/** Its subtasks, or the issues of an epic. */
async function onChildren(tx: Tx, project: FoundProject, issue: IssueRow): Promise<Waiting[]> {
  const children = await tx
    .select({
      number: issues.number,
      title: issues.title,
      status: { id: statuses.id, name: statuses.name, category: statuses.category },
    })
    .from(issues)
    .innerJoin(statuses, eq(statuses.id, issues.statusId))
    .where(and(eq(issues.parentId, issue.id), isNull(issues.archivedAt)))
    .orderBy(asc(issues.number));
  const left = children.filter((child) => child.status.category !== 'done');
  if (left.length === 0) return [];
  const one = issue.type === 'epic' ? 'issue' : 'subtask';
  return [
    {
      kind: 'subtask',
      text: `${left.length} of ${children.length} ${children.length === 1 ? one : `${one}s`} to be finished.`,
      sources: left.slice(0, mostChildren).map(({ number, title, status }) => ({
        kind: 'issue',
        key: `${project.key}-${number}`,
        title,
        status,
      })),
    },
  ];
}

const rule = { id: automationRules.id, name: automationRules.name };

/** Newest first, as this person may see it. */
async function readChanges(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  issueId: string,
  where: SQL | undefined,
  limit: number,
) {
  const rows = await tx
    .select({ change: activity, by: { id: users.id, name: users.name }, rule })
    .from(activity)
    .innerJoin(users, eq(users.id, activity.actorId))
    .leftJoin(automationRules, eq(automationRules.id, activity.automationRuleId))
    .where(and(eq(activity.issueId, issueId), visibleHistory(ctx, [project]), where))
    .orderBy(desc(activity.createdAt), desc(activity.id))
    .limit(limit);
  return rows.map(({ change, by, rule }) => ({
    kind: 'change' as const,
    id: change.id,
    at: change.createdAt.toISOString(),
    by,
    throughClaude: change.accessTokenId !== null,
    throughGithub: change.githubInstallationId !== null,
    rule: showRule(ctx, project, rule),
    action: change.action,
    field: change.field,
    // A description can be long, and the history below shows it.
    oldValue: change.field === 'description' ? null : change.oldValue,
    newValue: change.field === 'description' ? null : change.newValue,
  }));
}

/** When a field got the value it has. An issue that never changed it got it when it was created. */
async function sinceWhen(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  issueId: string,
  field: 'status' | 'assignee',
) {
  const where = or(
    and(eq(activity.action, 'issue.updated'), eq(activity.field, field)),
    eq(activity.action, 'issue.created'),
  );
  const [change] = await readChanges(tx, ctx, project, issueId, where, 1);
  return change ? [change] : [];
}

export async function catchUp(ctx: Ctx, key: string): Promise<z.input<typeof answer>> {
  return withWorkspace(ctx, async (tx) => {
    const { project, issue } = await findIssue(tx, ctx, key);
    const [status] = await tx
      .select({ name: statuses.name, category: statuses.category })
      .from(statuses)
      .where(eq(statuses.id, issue.statusId));
    const { said } = await readSaid(tx, issue.id);

    const waitingFor: Waiting[] = [];
    if (status!.category !== 'done') {
      const since = (field: 'status' | 'assignee') => sinceWhen(tx, ctx, project, issue.id, field);
      if (saysBlocked(status!.name)) {
        waitingFor.push({
          kind: 'status',
          text: `Whatever holds it up. Its status is “${status!.name}”.`,
          sources: await since('status'),
        });
      }
      waitingFor.push(
        ...onPulls((await pullsOnIssue(tx, ctx, project, issue.id)) ?? []),
        ...onAnswers(said),
        ...(await onChildren(tx, project, issue)),
      );
      // An epic is often nobody's.
      if (!issue.assigneeId && issue.type !== 'epic') {
        waitingFor.push({
          kind: 'assignee',
          text: 'Someone to take it. Nobody has it now.',
          sources: await since('assignee'),
        });
      }
    }

    const { enough, version } = prepareDiscussion(issue.title, said);
    const mayAsk = can(ctx, 'ai.use', project) && (await aiIsOn(tx));
    const ai = !mayAsk ? 'off' : enough ? 'ready' : 'few';
    return {
      finishedAt: status!.category === 'done' ? (issue.completedAt?.toISOString() ?? null) : null,
      waitingFor,
      changes: await readChanges(
        tx,
        ctx,
        project,
        issue.id,
        and(
          // Comments speak for themselves, and neither the order nor logged hours say where it stands.
          ne(activity.action, 'issue.reordered'),
          sql`split_part(${activity.action}, '.', 1) not in ('comment', 'time')`,
        ),
        mostChanges,
      ),
      discussion: { ai, version: ai === 'ready' ? version : '' },
    };
  });
}
