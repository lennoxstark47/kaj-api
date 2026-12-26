import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../../db/client.js';
import { automationRules, memberships, projectMembers, projects } from '../../db/schema.js';
import { record } from '../activity.js';
import type { Ctx } from '../context.js';
import { can } from '../permissions.js';

/*
 * Rules that Kaj turns off by itself. A paused rule stays off until a project manager turns it on
 * again, and it then acts for them.
 */

type Rule = typeof automationRules.$inferSelect;
export type PauseReason = NonNullable<Rule['pausedReason']>;
type Who = Parameters<typeof record>[1];

/** The project must be locked, or the rule. */
export async function pause(tx: Tx, who: Who, rule: Rule, reason: PauseReason) {
  await tx
    .update(automationRules)
    .set({
      enabled: false,
      pausedReason: reason,
      pausedAt: new Date(),
      version: sql`${automationRules.version} + 1`,
    })
    .where(eq(automationRules.id, rule.id));
  await record(tx, who, {
    projectId: rule.projectId,
    action: 'rule.paused',
    newValue: { ruleId: rule.id, name: rule.name, reason },
  });
}

/** Whether this person can manage the rules of a project now. Asked again before every run. */
export async function personFor(tx: Tx, projectId: string, userId: string) {
  const [row] = await tx
    .select({
      workspaceRole: memberships.role,
      deactivatedAt: memberships.deactivatedAt,
      role: projectMembers.role,
      timeSharedFrom: projects.timeSharedFrom,
    })
    .from(memberships)
    .innerJoin(projects, eq(projects.id, projectId))
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, memberships.userId)),
    )
    .where(eq(memberships.userId, userId));
  if (!row || row.deactivatedAt) return null;
  return can(row, 'automation.manage', row) ? row : null;
}

/** After someone left, lost their role or was deactivated. The change must be made already. */
export async function pauseRulesOf(tx: Tx, ctx: Ctx, userId: string) {
  const theirs = await tx
    .select()
    .from(automationRules)
    .where(and(eq(automationRules.actsFor, userId), eq(automationRules.enabled, true)))
    .orderBy(asc(automationRules.projectId), asc(automationRules.position));
  for (const rule of theirs) {
    if (!(await personFor(tx, rule.projectId, userId))) await pause(tx, ctx, rule, 'person');
  }
}

/** Every status that a rule names, wherever it names it. */
export function statusesIn(rule: Pick<Rule, 'trigger' | 'conditions' | 'actions'>) {
  const { trigger } = rule;
  return [
    ...(trigger.kind === 'status' ? [trigger.from, trigger.to] : []),
    ...rule.conditions.map((one) => (one.field === 'status' ? one.value : null)),
    ...rule.actions.map((one) => (one.kind === 'status' ? one.statusId : null)),
  ].filter((id) => id !== null);
}

export const rulesThatAreOn = (tx: Tx, projectIds: string[]) =>
  tx
    .select()
    .from(automationRules)
    .where(and(inArray(automationRules.projectId, projectIds), eq(automationRules.enabled, true)))
    .orderBy(asc(automationRules.position), asc(automationRules.id));

/** Before statuses are removed. */
export async function pauseRulesUsing(tx: Tx, ctx: Ctx, projectId: string, statusIds: string[]) {
  for (const rule of await rulesThatAreOn(tx, [projectId])) {
    if (statusesIn(rule).some((id) => statusIds.includes(id))) await pause(tx, ctx, rule, 'status');
  }
}
