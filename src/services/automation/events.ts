import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { RuleTrigger } from '../../contract/index.js';
import type { Tx } from '../../db/client.js';
import { automationRules, issues, statuses } from '../../db/schema.js';
import { addJob } from '../jobs.js';
import type { EventKind } from './details.js';

/*
 * Noticing what can start a rule. A job is written in the transaction of the change, and only when a
 * rule that is on could match, so a project without rules costs one small query for each change.
 */

/** A rule that is at work. It is in Ctx, so every change it makes says which rule and which chain. */
export type Automation = { ruleId: string; chainId: string; step: number };

const id = z.uuid();
const eventPayload = z.strictObject({
  /** Unique for what happened. A rule answers it once, however often the job runs. */
  event: id,
  issue: id,
  kind: z.enum([
    'created',
    'status',
    'field',
    'comment',
    'subtasks',
    'pull_opened',
    'pull_merged',
    'pull_closed',
    'checks_failed',
  ] satisfies EventKind[]),
  chain: id,
  /** 1 for what a person or GitHub did, 2 for what a rule did after that. */
  step: z.int().min(1),
  /** When, in milliseconds. A rule that was turned on later doesn't answer it. */
  at: z.int(),
  field: z.string().optional(),
  from: id.optional(),
  to: id.optional(),
  pull: id.optional(),
  /** 1 when Kaj sees this pull request for the first time, so it may be older than the rule. */
  first: z.literal(1).optional(),
  /** The rule that did it. */
  rule: id.optional(),
});
export type RuleEvent = z.output<typeof eventPayload>;

export const ruleJob = { name: 'automation.event', payload: eventPayload };

/** What a pull request must tell for a rule to match. */
export type PullFacts = {
  baseBranch: string;
  fromFork: boolean;
  openedAt: Date;
  mergedAt: Date | null;
};

const fitsBranch = (pattern: string | null, branch: string) =>
  pattern === null ||
  (pattern.endsWith('*') ? branch.startsWith(pattern.slice(0, -1)) : branch === pattern);

/** GitHub's times have no milliseconds, so the second in which a rule was turned on counts. */
const notBefore = (time: Date | null, since: Date) =>
  time !== null && time.getTime() >= Math.floor(since.getTime() / 1000) * 1000;

/** Merged into a branch the rule looks at, and since it was turned on. */
export const countsAsMerged = (branch: string | null, since: Date, pull: PullFacts) =>
  !pull.fromFork && notBefore(pull.mergedAt, since) && fitsBranch(branch, pull.baseBranch);

/** Whether this is what the rule waits for. The rest is looked at when it runs. */
export function matches(
  rule: { id: string; trigger: RuleTrigger; enabledAt: Date | null },
  event: Pick<RuleEvent, 'kind' | 'at' | 'field' | 'from' | 'to' | 'first' | 'rule'>,
  pull?: PullFacts,
) {
  const { trigger, enabledAt } = rule;
  if (!enabledAt || enabledAt.getTime() > event.at) return false;
  // It doesn't hear its own change, unless that finished the last subtask of another issue.
  if (event.rule === rule.id && event.kind !== 'subtasks') return false;
  switch (trigger.kind) {
    case 'created':
    case 'comment':
    case 'subtasks':
      return event.kind === trigger.kind;
    case 'status':
      return (
        event.kind === 'status' &&
        (trigger.from === null || trigger.from === event.from) &&
        (trigger.to === null || trigger.to === event.to)
      );
    case 'field':
      return event.kind === 'field' && trigger.field === event.field;
    case 'pull_opened':
      return (
        event.kind === 'pull_opened' &&
        !!pull &&
        !pull.fromFork &&
        fitsBranch(trigger.branch, pull.baseBranch) &&
        (event.first !== 1 || notBefore(pull.openedAt, enabledAt))
      );
    case 'pull_merged':
      if (!pull || pull.fromFork) return false;
      // Closing the last open one can complete "every", if another was merged before.
      if (event.kind === 'pull_closed') return trigger.every;
      return event.kind === 'pull_merged' && countsAsMerged(trigger.branch, enabledAt, pull);
    case 'checks_failed':
      return (
        event.kind === 'checks_failed' &&
        !!pull &&
        !pull.fromFork &&
        (event.first !== 1 || notBefore(pull.openedAt, enabledAt))
      );
  }
}

const rulesOn = (tx: Tx, projectId: string) =>
  tx
    .select({
      id: automationRules.id,
      trigger: automationRules.trigger,
      enabledAt: automationRules.enabledAt,
    })
    .from(automationRules)
    .where(and(eq(automationRules.projectId, projectId), eq(automationRules.enabled, true)));

type Happened = Pick<RuleEvent, 'issue' | 'kind' | 'field' | 'from' | 'to' | 'pull' | 'first'> & {
  /** The row in history, where there is one. */
  event?: string;
};

/** Writes a job if a rule could match. */
export async function notice(
  tx: Tx,
  { workspaceId, automation }: { workspaceId: string; automation?: Automation | undefined },
  projectId: string,
  happened: Happened[],
  pull?: PullFacts,
) {
  if (happened.length === 0) return;
  const rules = await rulesOn(tx, projectId);
  if (rules.length === 0) return;
  for (const { event = crypto.randomUUID(), ...what } of happened) {
    const at = Date.now();
    if (!rules.some((rule) => matches(rule, { ...what, at, rule: automation?.ruleId }, pull)))
      continue;
    const given = Object.entries(what).filter(([, value]) => value !== undefined);
    await addJob(tx, workspaceId, ruleJob, {
      ...(Object.fromEntries(given) as typeof what),
      event,
      at,
      chain: automation?.chainId ?? event,
      step: (automation?.step ?? 0) + 1,
      ...(automation ? { rule: automation.ruleId } : {}),
    });
  }
}

/** The names that history uses, and those that rules use. The others start nothing. */
const fieldNames: Record<string, string> = {
  assignee: 'assignee',
  priority: 'priority',
  points: 'points',
  estimateMinutes: 'estimate',
  dueOn: 'due',
  labels: 'labels',
  sprint: 'sprint',
  parent: 'epic',
  type: 'type',
};

type Change = {
  projectId?: string;
  issueId?: string;
  action: string;
  field?: string;
  oldValue?: unknown;
  newValue?: unknown;
};

/** For every row of history. Most lead to nothing. */
export async function noticeChange(
  tx: Tx,
  who: Parameters<typeof notice>[1],
  change: Change,
  event: string,
) {
  const { projectId, issueId: issue, action, field } = change;
  if (!projectId || !issue) return;
  if (action === 'issue.created') {
    await notice(tx, who, projectId, [{ event, issue, kind: 'created' }]);
  } else if (action === 'comment.added') {
    await notice(tx, who, projectId, [{ event, issue, kind: 'comment' }]);
  } else if (action === 'issue.updated' && field === 'status') {
    const [from, to] = [change.oldValue, change.newValue] as { id: string; category: string }[];
    await notice(tx, who, projectId, [
      { event, issue, kind: 'status', from: from!.id, to: to!.id },
    ]);
    if (to!.category !== 'done' || from!.category === 'done') return;
    const parent = await parentWithoutOpenSubtasks(tx, issue);
    if (parent) await notice(tx, who, projectId, [{ issue: parent, kind: 'subtasks' }]);
  } else if (action === 'issue.updated' && field && Object.hasOwn(fieldNames, field)) {
    if (field === 'parent' && (await isSubtask(tx, issue))) return;
    await notice(tx, who, projectId, [{ event, issue, kind: 'field', field: fieldNames[field] }]);
  }
}

/** A subtask belongs to an issue, not to an epic. */
const isSubtask = async (tx: Tx, issueId: string) =>
  (await tx.$count(issues, and(eq(issues.id, issueId), eq(issues.type, 'subtask')))) > 0;

/** The issue a subtask belongs to, if this was the last one to finish. */
async function parentWithoutOpenSubtasks(tx: Tx, issueId: string) {
  const [issue] = await tx
    .select({ parentId: issues.parentId })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.type, 'subtask')));
  if (!issue?.parentId) return null;
  return (await openSubtasks(tx, issue.parentId)) === 0 ? issue.parentId : null;
}

export async function openSubtasks(tx: Tx, parentId: string) {
  const [row] = await tx
    .select({ open: sql<number>`count(*)::int` })
    .from(issues)
    .innerJoin(statuses, eq(statuses.id, issues.statusId))
    .where(
      and(
        eq(issues.parentId, parentId),
        eq(issues.type, 'subtask'),
        isNull(issues.archivedAt),
        ne(statuses.category, 'done'),
      ),
    );
  return row!.open;
}
