import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  createRuleBody,
  RuleAction,
  RuleCondition,
  RuleTrigger,
  updateRuleBody,
} from '../../contract/index.js';
import { withWorkspace, type Tx } from '../../db/client.js';
import {
  automationRules,
  automationRuns,
  issues,
  labels,
  memberships,
  projectMembers,
  projectRepositories,
  projects,
  statuses,
  users,
} from '../../db/schema.js';
import { record } from '../activity.js';
import type { Ctx } from '../context.js';
import { conflict, invalid, notFound } from '../errors.js';
import { requirePermission } from '../permissions.js';
import { findProject, type FoundProject } from '../projects.js';
import type { PauseReason } from './pausing.js';

/*
 * The rules of a project. Whoever saves one becomes the person it acts for, so nobody can use
 * another person's access by editing their rule. Running them is in running.ts.
 */

export const mostActive = 20;
const mostRules = 100;

type Rule = typeof automationRules.$inferSelect;
type Parts = { trigger: RuleTrigger; conditions: RuleCondition[]; actions: RuleAction[] };

/** The rest of "Paused because …". */
const reasons: Record<PauseReason, (person: string) => string> = {
  person: (person) => `${person} can no longer manage the rules of this project`,
  status: () => 'a status it uses was removed',
  failures: () => 'it was refused 10 times in a row',
};

async function describe(tx: Tx, rules: Rule[]) {
  if (rules.length === 0) return [];
  const people = await tx
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(
      inArray(
        users.id,
        rules.map((rule) => rule.actsFor),
      ),
    );
  const last = await tx
    .selectDistinctOn([automationRuns.ruleId], {
      ruleId: automationRuns.ruleId,
      at: automationRuns.createdAt,
      result: automationRuns.result,
    })
    .from(automationRuns)
    .where(
      inArray(
        automationRuns.ruleId,
        rules.map((rule) => rule.id),
      ),
    )
    .orderBy(automationRuns.ruleId, desc(automationRuns.createdAt));
  return rules.map((rule) => {
    const actsFor = people.find((person) => person.id === rule.actsFor)!;
    const run = last.find((one) => one.ruleId === rule.id);
    return {
      id: rule.id,
      name: rule.name,
      trigger: rule.trigger,
      conditions: rule.conditions,
      actions: rule.actions,
      enabled: rule.enabled,
      actsFor,
      changedAt: rule.changedAt.toISOString(),
      paused:
        rule.pausedReason && rule.pausedAt
          ? {
              at: rule.pausedAt.toISOString(),
              reason: reasons[rule.pausedReason](actsFor.name),
            }
          : null,
      lastRun: run ? { at: run.at.toISOString(), result: run.result } : null,
      removed: rule.removedAt !== null,
      version: rule.version,
    };
  });
}

export async function readChoices(tx: Tx, project: FoundProject) {
  const list = await tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(eq(statuses.projectId, project.id))
    .orderBy(asc(statuses.position));
  const labelList = await tx
    .select({ id: labels.id, name: labels.name })
    .from(labels)
    .where(eq(labels.projectId, project.id))
    .orderBy(asc(sql`lower(${labels.name})`));
  const epics = await tx
    .select({ id: issues.id, number: issues.number, title: issues.title })
    .from(issues)
    .where(
      and(eq(issues.projectId, project.id), eq(issues.type, 'epic'), isNull(issues.archivedAt)),
    )
    .orderBy(asc(sql`lower(${issues.title})`), asc(issues.number));
  const people = await peopleIn(tx, project.id);
  const repositories = await tx.$count(
    projectRepositories,
    eq(projectRepositories.projectId, project.id),
  );
  return {
    statuses: list,
    labels: labelList,
    epics: epics.map(({ number, ...epic }) => ({ ...epic, key: `${project.key}-${number}` })),
    people,
    github: repositories > 0,
  };
}

const peopleIn = (tx: Tx, projectId: string) =>
  tx
    .select({ id: users.id, name: users.name })
    .from(projectMembers)
    .innerJoin(
      memberships,
      and(eq(memberships.userId, projectMembers.userId), isNull(memberships.deactivatedAt)),
    )
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(eq(projectMembers.projectId, projectId))
    .orderBy(asc(sql`lower(${users.name})`), asc(users.id));

/** Rules that aren't removed, in the order they run. */
const readRules = (tx: Tx, projectId: string) =>
  tx
    .select()
    .from(automationRules)
    .where(and(eq(automationRules.projectId, projectId), isNull(automationRules.removedAt)))
    .orderBy(asc(automationRules.position), asc(automationRules.id));

async function list(tx: Tx, project: FoundProject) {
  return {
    rules: await describe(tx, await readRules(tx, project.id)),
    mostActive,
    choices: await readChoices(tx, project),
  };
}

export async function listRules(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    requirePermission(ctx, 'automation.view', project);
    return list(tx, project);
  });
}

/** The rule and its project, or "not found". Removed ones too, for those who come from history. */
export async function findRule(tx: Tx, ctx: Ctx, id: string, options: { lock?: boolean } = {}) {
  const what = 'This rule';
  const [found] = await tx
    .select({ key: projects.key })
    .from(automationRules)
    .innerJoin(projects, eq(projects.id, automationRules.projectId))
    .where(eq(automationRules.id, id));
  if (!found) throw notFound(what);
  const project = await findProject(tx, ctx, found.key, { ...options, what });
  requirePermission(ctx, 'automation.view', project);
  // Again, because someone may have changed it while we waited for the lock.
  const [rule] = await tx.select().from(automationRules).where(eq(automationRules.id, id));
  return { project, rule: rule! };
}

export const describeRule = async (tx: Tx, rule: Rule) => (await describe(tx, [rule]))[0]!;

function requireOpen(project: FoundProject) {
  if (project.archivedAt) {
    throw conflict('project_archived', `${project.name} is archived. Restore the project first.`);
  }
}

/** Everything a rule names must be in its own project, and its parts must make sense together. */
async function requireSense(
  tx: Tx,
  project: FoundProject,
  { trigger, conditions, actions }: Parts,
) {
  const here = await tx
    .select({ id: statuses.id })
    .from(statuses)
    .where(eq(statuses.projectId, project.id));
  const isStatus = (id: string | null) => id === null || here.some((status) => status.id === id);
  const chooseStatus = `Choose a status in ${project.name}`;
  if (trigger.kind === 'status') {
    if (!isStatus(trigger.from) || !isStatus(trigger.to)) throw invalid({ trigger: chooseStatus });
    if (trigger.from !== null && trigger.from === trigger.to) {
      throw invalid({ trigger: "A status can't change to itself. Choose two different ones" });
    }
  }
  const people = (await peopleIn(tx, project.id)).map((person) => person.id);
  const isLabel = async (id: string) =>
    (await tx.$count(labels, and(eq(labels.projectId, project.id), eq(labels.id, id)))) > 0;
  const isEpic = async (id: string) =>
    (await tx.$count(
      issues,
      and(eq(issues.projectId, project.id), eq(issues.id, id), eq(issues.type, 'epic')),
    )) > 0;

  for (const condition of conditions) {
    const { field, value } = condition;
    if (field === 'status' && !isStatus(value)) throw invalid({ conditions: chooseStatus });
    if (value === null) continue;
    if (field === 'assignee' && !people.includes(value)) {
      throw invalid({ conditions: `Choose someone in ${project.name}` });
    }
    if (field === 'label' && !(await isLabel(value))) {
      throw invalid({ conditions: `Choose a label in ${project.name}` });
    }
    if (field === 'epic' && !(await isEpic(value))) {
      throw invalid({ conditions: `Choose an epic in ${project.name}` });
    }
  }

  const once = new Set<string>();
  for (const action of actions) {
    if (action.kind === 'status' && !isStatus(action.statusId)) {
      throw invalid({ actions: chooseStatus });
    }
    if (
      action.kind === 'assign' &&
      !['reporter', 'nobody'].includes(action.to) &&
      !people.includes(action.to)
    ) {
      throw invalid({ actions: `Choose someone in ${project.name}` });
    }
    if (action.kind === 'add_label' || action.kind === 'remove_label') {
      if (!(await isLabel(action.labelId))) {
        throw invalid({ actions: `Choose a label in ${project.name}` });
      }
    } else if (action.kind === 'comment') {
      if (/\{pull request\}/i.test(action.body) && !startsFromPull(trigger)) {
        throw invalid({
          actions:
            '{pull request} works only in a rule that starts from a pull request. Take it out of the comment',
        });
      }
    } else if (once.has(action.kind)) {
      throw invalid({ actions: 'The same action is in the rule twice. Keep one' });
    }
    once.add(action.kind);
  }
}

export const startsFromPull = (trigger: RuleTrigger) =>
  ['pull_opened', 'pull_merged', 'checks_failed'].includes(trigger.kind);

async function requireRoom(tx: Tx, project: FoundProject) {
  const active = await tx.$count(
    automationRules,
    and(eq(automationRules.projectId, project.id), eq(automationRules.enabled, true)),
  );
  if (active >= mostActive) {
    throw conflict(
      'too_many_rules',
      `${project.name} has ${mostActive} rules on, which is the most. Turn one off first.`,
    );
  }
}

/** What history says about a rule. */
const named = (rule: Pick<Rule, 'id' | 'name'>, more: object = {}) => ({
  ruleId: rule.id,
  name: rule.name,
  ...more,
});

export async function createRule(ctx: Ctx, key: string, body: z.output<typeof createRuleBody>) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key, { lock: true });
    requirePermission(ctx, 'automation.manage', project);
    requireOpen(project);
    await requireSense(tx, project, body);
    const all = await readRules(tx, project.id);
    if (all.length >= mostRules) {
      throw conflict('too_many_rules', `${project.name} has ${mostRules} rules. Remove one first.`);
    }
    if (body.enabled) await requireRoom(tx, project);
    const [rule] = await tx
      .insert(automationRules)
      .values({
        workspaceId: ctx.workspaceId,
        projectId: project.id,
        position: (all.at(-1)?.position ?? -1) + 1,
        actsFor: ctx.userId,
        ...body,
        enabledAt: body.enabled ? new Date() : null,
        changedAt: new Date(),
      })
      .returning();
    await record(tx, ctx, {
      projectId: project.id,
      action: 'rule.created',
      newValue: named(rule!, { enabled: rule!.enabled }),
    });
    return describeRule(tx, rule!);
  });
}

async function openRule(tx: Tx, ctx: Ctx, id: string) {
  const found = await findRule(tx, ctx, id, { lock: true });
  requirePermission(ctx, 'automation.manage', found.project);
  if (found.rule.removedAt) throw notFound('This rule');
  return found;
}

export async function updateRule(
  ctx: Ctx,
  id: string,
  { version, ...body }: z.output<typeof updateRuleBody>,
) {
  return withWorkspace(ctx, async (tx) => {
    const { project, rule } = await openRule(tx, ctx, id);
    requireOpen(project);
    if (version !== rule.version) {
      throw conflict(
        'version_conflict',
        'This rule changed while you were working. Open it again, then save.',
        { version: rule.version },
      );
    }
    const next = {
      name: body.name ?? rule.name,
      trigger: body.trigger ?? rule.trigger,
      conditions: body.conditions ?? rule.conditions,
      actions: body.actions ?? rule.actions,
      enabled: body.enabled ?? rule.enabled,
    };
    // A rule that names something that is gone can still be renamed or turned off, but not on.
    if (next.enabled || body.trigger || body.conditions || body.actions) {
      await requireSense(tx, project, next);
    }
    const turnedOn = next.enabled && !rule.enabled;
    if (turnedOn) await requireRoom(tx, project);
    const [saved] = await tx
      .update(automationRules)
      .set({
        ...next,
        actsFor: ctx.userId,
        changedAt: new Date(),
        version: rule.version + 1,
        ...(turnedOn
          ? { enabledAt: new Date(), pausedReason: null, pausedAt: null, failures: 0 }
          : {}),
      })
      .where(eq(automationRules.id, id))
      .returning();
    const parts = (['name', 'trigger', 'conditions', 'actions'] as const).filter(
      (part) => JSON.stringify(next[part]) !== JSON.stringify(rule[part]),
    );
    if (parts.length > 0) {
      await record(tx, ctx, {
        projectId: project.id,
        action: 'rule.changed',
        oldValue: named(rule),
        newValue: named(saved!, { parts }),
      });
    }
    if (next.enabled !== rule.enabled) {
      await record(tx, ctx, {
        projectId: project.id,
        action: next.enabled ? 'rule.turned_on' : 'rule.turned_off',
        newValue: named(saved!),
      });
    }
    return describeRule(tx, saved!);
  });
}

/** Only marked as removed, because history points to it. */
export async function removeRule(ctx: Ctx, id: string) {
  await withWorkspace(ctx, async (tx) => {
    const { project, rule } = await openRule(tx, ctx, id);
    await tx
      .update(automationRules)
      .set({ removedAt: new Date(), enabled: false, version: rule.version + 1 })
      .where(eq(automationRules.id, id));
    await record(tx, ctx, {
      projectId: project.id,
      action: 'rule.removed',
      oldValue: named(rule),
    });
  });
}

export async function orderRules(ctx: Ctx, key: string, ids: string[]) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key, { lock: true });
    requirePermission(ctx, 'automation.manage', project);
    requireOpen(project);
    const all = await readRules(tx, project.id);
    const same =
      ids.length === all.length &&
      new Set(ids).size === ids.length &&
      all.every((rule) => ids.includes(rule.id));
    if (!same) {
      throw conflict('rules_changed', 'The list of rules changed. Look at it again, then move it.');
    }
    if (all.some((rule, place) => rule.id !== ids[place])) {
      for (const [position, id] of ids.entries()) {
        await tx.update(automationRules).set({ position }).where(eq(automationRules.id, id));
      }
      await record(tx, ctx, { projectId: project.id, action: 'rule.reordered' });
    }
    return list(tx, project);
  });
}
