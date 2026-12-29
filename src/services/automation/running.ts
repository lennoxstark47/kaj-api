import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { RuleAction, RuleCondition, RuleResult } from '../../contract/index.js';
import { withWorkspace, type Tx } from '../../db/client.js';
import {
  automationRules,
  automationRuns,
  issueLabels,
  issuePullRequests,
  issues,
  labels,
  projectRepositories,
  projects,
  pullRequests,
  sprints,
  statuses,
  workspaces,
} from '../../db/schema.js';
import { commentIn } from '../comments.js';
import type { Ctx } from '../context.js';
import { AppError, conflict } from '../errors.js';
import { updateIn, type IssueChanges } from '../issues.js';
import { WaitUntil, type AnyJobKind, type Job } from '../jobs.js';
import type { Changed, RunDetails } from './details.js';
import { countsAsMerged, matches, openSubtasks, ruleJob, type RuleEvent } from './events.js';
import { pause, personFor } from './pausing.js';

/*
 * Running rules. Each rule has its own transaction, with its actions, their history and the line in
 * the log. Actions go through the services that everyone uses, as the person the rule acts for, so a
 * rule can't get past the workflow or do more than they can.
 */

export const limits = { steps: 5, runsEachHour: 1000, failures: 10 };

type Rule = typeof automationRules.$inferSelect;
type Work = Pick<Job, 'workspaceId'>;
/** RunDetails without its start, which is the same for every rule that answers an event. */
type Outcome = RunDetails extends infer D
  ? D extends RunDetails
    ? Omit<D, 'start'>
    : never
  : never;
type Answer = { result: RuleResult; outcome: Outcome };

const inside = <T>({ workspaceId }: Work, userId: string | null, fn: (tx: Tx) => Promise<T>) =>
  withWorkspace({ workspaceId, userId }, fn);

/** The job for one event. Safe to repeat: a rule that answered it already does nothing. */
export async function runRules(job: Work, event: RuleEvent) {
  const rules = await inside(job, null, async (tx) => {
    const pull = await readPull(tx, event);
    const all = await tx
      .select({ rule: automationRules })
      .from(automationRules)
      .innerJoin(issues, eq(issues.projectId, automationRules.projectId))
      .where(and(eq(issues.id, event.issue), eq(automationRules.enabled, true)))
      .orderBy(asc(automationRules.position), asc(automationRules.id));
    return all.map((row) => row.rule).filter((rule) => matches(rule, event, pull));
  });
  const problems: unknown[] = [];
  for (const rule of rules) {
    try {
      await runOne(job, rule, event);
    } catch (error) {
      if (error instanceof WaitUntil) throw error;
      // The others still get their turn. The job is then tried again, for this one alone.
      problems.push(error);
    }
  }
  if (problems.length > 0) throw problems[0];
}

async function readPull(tx: Tx, { pull }: RuleEvent) {
  if (!pull) return undefined;
  const [row] = await tx.select().from(pullRequests).where(eq(pullRequests.id, pull));
  return row;
}

async function runOne(job: Work, { id: ruleId, projectId, actsFor }: Rule, event: RuleEvent) {
  await inside(job, actsFor, async (tx) => {
    // The project first, as every change to an issue does. Then nothing here moves under us.
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('update');
    const [rule] = await tx
      .select()
      .from(automationRules)
      .where(and(eq(automationRules.id, ruleId), eq(automationRules.enabled, true)));
    const pull = await readPull(tx, event);
    if (!project || !rule || !matches(rule, event, pull)) return;
    const answered = and(
      eq(automationRuns.ruleId, rule.id),
      eq(automationRuns.eventId, event.event),
    );
    if ((await tx.$count(automationRuns, answered)) > 0) return;
    await waitForRoom(tx, job.workspaceId);

    const [issue] = await tx.select().from(issues).where(eq(issues.id, event.issue));
    const runId = crypto.randomUUID();
    const person = await personFor(tx, projectId, rule.actsFor);
    const [workspace] = await tx.select({ slug: workspaces.slug }).from(workspaces);
    const ctx: Ctx = {
      workspaceId: job.workspaceId,
      workspaceSlug: workspace!.slug,
      userId: rule.actsFor,
      workspaceRole: person?.workspaceRole ?? 'member',
      accessTokenId: null,
      requestId: runId,
      automation: { ruleId: rule.id, chainId: event.chain, step: event.step },
    };
    const { result, outcome } =
      (await stopped(tx, rule, event)) ??
      (person ? null : { result: 'refused' as const, outcome: { why: 'person' as const } }) ??
      (project.archivedAt || issue!.archivedAt
        ? { result: 'nothing' as const, outcome: { why: 'archived' as const } }
        : null) ??
      (await noLongerSo(tx, projectId, rule, event)) ??
      (await firstUntrue(tx, issue!, rule.conditions)) ??
      (await act(tx, ctx, `${project.key}-${issue!.number}`, rule, pull?.number));

    await tx.insert(automationRuns).values({
      id: runId,
      workspaceId: job.workspaceId,
      ruleId: rule.id,
      issueId: event.issue,
      eventId: event.event,
      chainId: event.chain,
      step: event.step,
      result,
      details: {
        start: {
          kind: event.kind,
          ...(event.field ? { field: event.field } : {}),
          ...(pull ? { pull: pull.number } : {}),
          ...(event.rule ? { rule: event.rule } : {}),
        },
        ...outcome,
      },
    });
    if (!person) await pause(tx, ctx, rule, 'person');
    else if (result === 'refused') {
      await tx
        .update(automationRules)
        .set({ failures: rule.failures + 1 })
        .where(eq(automationRules.id, rule.id));
      if (rule.failures + 1 >= limits.failures) await pause(tx, ctx, rule, 'failures');
    } else if (result === 'done' && rule.failures > 0) {
      await tx.update(automationRules).set({ failures: 0 }).where(eq(automationRules.id, rule.id));
    }
  });
}

/** Too many in the last hour: the job waits until the oldest of them is an hour old. */
async function waitForRoom(tx: Tx, workspaceId: string) {
  const [oldest] = await tx
    .select({ at: automationRuns.createdAt })
    .from(automationRuns)
    .where(
      and(
        eq(automationRuns.workspaceId, workspaceId),
        sql`${automationRuns.createdAt} > now() - interval '1 hour'`,
      ),
    )
    .orderBy(desc(automationRuns.createdAt))
    .offset(limits.runsEachHour - 1)
    .limit(1);
  if (oldest) throw new WaitUntil(new Date(oldest.at.getTime() + 60 * 60 * 1000));
}

/** Rules that start each other must come to an end. */
async function stopped(tx: Tx, rule: Rule, event: RuleEvent): Promise<Answer | null> {
  if (event.step > limits.steps) return { result: 'stopped', outcome: { why: 'steps' } };
  const before = await tx.$count(
    automationRuns,
    and(
      eq(automationRuns.chainId, event.chain),
      eq(automationRuns.ruleId, rule.id),
      eq(automationRuns.issueId, event.issue),
      eq(automationRuns.result, 'done'),
    ),
  );
  return before > 0 ? { result: 'stopped', outcome: { why: 'again' } } : null;
}

/**
 * What started the rule may be over by now: two jobs can run in either order, and GitHub may have
 * been away. "Opened" must not pull back an issue whose pull request is merged already.
 */
async function noLongerSo(
  tx: Tx,
  projectId: string,
  rule: Rule,
  event: RuleEvent,
): Promise<Answer | null> {
  const nothing = (outcome: Outcome): Answer => ({ result: 'nothing', outcome });
  const { trigger } = rule;
  if (trigger.kind === 'subtasks') {
    return (await openSubtasks(tx, event.issue)) > 0 ? nothing({ why: 'subtasks_open' }) : null;
  }
  if (!event.pull) return null;
  const linked = await tx
    .select({ pull: pullRequests })
    .from(issuePullRequests)
    .innerJoin(pullRequests, eq(pullRequests.id, issuePullRequests.pullRequestId))
    .innerJoin(
      projectRepositories,
      and(
        eq(projectRepositories.repositoryId, pullRequests.repositoryId),
        eq(projectRepositories.projectId, projectId),
      ),
    )
    .where(
      and(eq(issuePullRequests.issueId, event.issue), eq(issuePullRequests.removedByHand, false)),
    )
    .orderBy(asc(pullRequests.number));
  // Anyone can open one from a fork and name an issue, so those never start or hold up a rule.
  const pulls = linked.map((row) => row.pull).filter((pull) => !pull.fromFork);
  const own = pulls.find((pull) => pull.id === event.pull);
  if (!own) return nothing({ why: 'pull_not_linked' });
  const isOpen = (pull: typeof own) => pull.state === 'open' || pull.state === 'draft';
  if (trigger.kind === 'pull_opened') return isOpen(own) ? null : nothing({ why: 'pull_not_open' });
  if (trigger.kind === 'checks_failed') {
    if (!isOpen(own)) return nothing({ why: 'pull_not_open' });
    return own.checks === 'failed' ? null : nothing({ why: 'checks_not_failed' });
  }
  if (trigger.kind === 'pull_merged' && trigger.every) {
    const open = pulls.find(isOpen);
    if (open) return nothing({ why: 'pull_open', pull: open.number });
    const merged = pulls.some((pull) => countsAsMerged(trigger.branch, rule.enabledAt!, pull));
    if (!merged) return nothing({ why: 'pull_not_merged' });
  }
  return null;
}

type IssueRow = typeof issues.$inferSelect;

/** Conditions look at the issue as it is now. */
async function firstUntrue(
  tx: Tx,
  issue: IssueRow,
  conditions: RuleCondition[],
): Promise<Answer | null> {
  if (conditions.length === 0) return null;
  const [status] = await tx.select().from(statuses).where(eq(statuses.id, issue.statusId));
  const has = await tx
    .select({ id: issueLabels.labelId })
    .from(issueLabels)
    .where(eq(issueLabels.issueId, issue.id));
  const [parent] = issue.parentId
    ? await tx.select().from(issues).where(eq(issues.id, issue.parentId))
    : [];
  // A subtask is in the epic and in the sprint of the issue it belongs to.
  const above = issue.type === 'subtask' ? parent : issue;
  const active = above?.sprintId
    ? await tx.$count(sprints, and(eq(sprints.id, above.sprintId), eq(sprints.state, 'active')))
    : 0;
  const equal = (condition: RuleCondition) => {
    switch (condition.field) {
      case 'type':
        return issue.type === condition.value;
      case 'status':
        return issue.statusId === condition.value;
      case 'category':
        return status!.category === condition.value;
      case 'priority':
        return issue.priority === condition.value;
      case 'assignee':
        return issue.assigneeId === condition.value;
      case 'label':
        return condition.value === null
          ? has.length === 0
          : has.some((label) => label.id === condition.value);
      case 'epic':
        return (above?.parentId ?? null) === condition.value;
      case 'sprint':
        return active > 0;
    }
  };
  const untrue = conditions.find((condition) => equal(condition) !== (condition.is === 'is'));
  return untrue ? { result: 'nothing', outcome: { why: 'condition', condition: untrue } } : null;
}

/** All of its actions, or none of them. */
async function act(
  tx: Tx,
  ctx: Ctx,
  key: string,
  rule: Rule,
  pull: number | undefined,
): Promise<Answer> {
  try {
    const changed = await tx.transaction(async (step) => {
      const all: Changed[] = [];
      for (const action of rule.actions) {
        const done = await doAction(step, ctx, key, action, pull);
        if (done) all.push(done);
      }
      return all;
    });
    return changed.length > 0
      ? { result: 'done', outcome: { changed } }
      : { result: 'nothing', outcome: { why: 'already' } };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const { code, message } = error;
    return { result: 'refused', outcome: { why: 'refused', code, message } };
  }
}

async function doAction(
  tx: Tx,
  ctx: Ctx,
  key: string,
  action: RuleAction,
  pull: number | undefined,
): Promise<Changed | null> {
  if (action.kind === 'comment') {
    const body = action.body
      .replace(/\{issue\}/gi, key)
      .replace(/\{pull request\}/gi, pull ? `#${pull}` : 'the pull request');
    await commentIn(tx, ctx, key, body);
    return { kind: 'comment' };
  }
  const number = Number(key.split('-')[1]);
  const [issue] = await tx
    .select()
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .where(and(eq(projects.key, key.split('-')[0]!), eq(issues.number, number)));
  const { issues: now } = issue!;
  const change = async (changes: IssueChanges, changed: Changed) => {
    const { version } = await updateIn(tx, ctx, key, changes);
    return version > now.version ? changed : null;
  };
  switch (action.kind) {
    case 'status':
      return change({ statusId: action.statusId }, action);
    case 'assign': {
      const to =
        action.to === 'nobody' ? null : action.to === 'reporter' ? now.reporterId : action.to;
      return change({ assigneeId: to }, { kind: 'assign', to });
    }
    case 'priority':
      return change({ priority: action.priority }, action);
    case 'add_label':
    case 'remove_label': {
      const all = await tx
        .select({ id: labels.id, name: labels.name })
        .from(issueLabels)
        .innerJoin(labels, eq(labels.id, issueLabels.labelId))
        .where(eq(issueLabels.issueId, now.id));
      const others = all.filter((label) => label.id !== action.labelId).map((label) => label.name);
      if (action.kind === 'remove_label') return change({ labels: others }, action);
      const [label] = await tx.select().from(labels).where(eq(labels.id, action.labelId));
      if (others.length >= 20) {
        throw conflict('too_many_labels', `${key} has 20 labels, which is the most.`);
      }
      return change({ labels: [...others, label!.name] }, action);
    }
    case 'sprint': {
      if (action.to === 'backlog') return change({ sprintId: null }, action);
      const [active] = await tx
        .select({ id: sprints.id })
        .from(sprints)
        .where(and(eq(sprints.projectId, now.projectId), eq(sprints.state, 'active')));
      if (!active) throw conflict('no_active_sprint', 'There is no active sprint.');
      return change({ sprintId: active.id }, action);
    }
  }
}

export const automationJobs: AnyJobKind[] = [{ ...ruleJob, run: runRules }];
