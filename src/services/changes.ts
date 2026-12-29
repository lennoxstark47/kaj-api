import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { projectActivityQuery } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import { activity, automationRules, issues, projects, users } from '../db/schema.js';
import { showRule } from './automation/shown.js';
import type { Ctx } from './context.js';
import { invalid } from './errors.js';
import { findIssue } from './issue-views.js';
import { findMoment, findPerson, findProjectKey, visibleProjects } from './names.js';
import type { ProjectAccess } from './permissions.js';
import { findProject } from './projects.js';
import { visibleHistory } from './time-access.js';

/* What changed, across issues. The history of one issue for its own screen is in issue-views.ts. */

const about = alias(users, 'about');

/** Newest first. "after" is the id of the last change already seen. */
async function selectChanges(
  tx: Tx,
  ctx: Ctx,
  inside: (ProjectAccess & { id: string })[],
  where: (SQL | undefined)[],
  { limit, after }: { limit: number; after?: string | undefined },
) {
  const rows = await tx
    .select({
      id: activity.id,
      at: activity.createdAt,
      by: { id: users.id, name: users.name },
      tokenId: activity.accessTokenId,
      rule: { id: automationRules.id, name: automationRules.name },
      projectId: projects.id,
      onGithub: isNotNull(activity.githubInstallationId).mapWith(Boolean),
      action: activity.action,
      field: activity.field,
      oldValue: activity.oldValue,
      newValue: activity.newValue,
      projectKey: projects.key,
      issue: { number: issues.number, type: issues.type, title: issues.title },
      about: { id: about.id, name: about.name },
    })
    .from(activity)
    .innerJoin(projects, eq(projects.id, activity.projectId))
    .innerJoin(users, eq(users.id, activity.actorId))
    .leftJoin(issues, eq(issues.id, activity.issueId))
    .leftJoin(automationRules, eq(automationRules.id, activity.automationRuleId))
    .leftJoin(
      about,
      // Changes to members, time and timesheets say whose they are.
      sql`split_part(${activity.action}, '.', 1) in ('member', 'time', 'timesheet')
        and ${about.id} = coalesce(${activity.newValue}->>'userId', ${activity.oldValue}->>'userId')::uuid`,
    )
    .where(
      and(
        ...where,
        // The place of a card among others says nothing in a list of changes.
        ne(activity.action, 'issue.reordered'),
        after
          ? sql`(${activity.createdAt}, ${activity.id}) <
              (select x.created_at, x.id from activity x where x.id = ${after})`
          : undefined,
      ),
    )
    .orderBy(desc(activity.createdAt), desc(activity.id))
    .limit(limit + 1);
  const shown = rows.slice(0, limit);
  return {
    changes: shown.map(({ at, projectKey, projectId, issue, onGithub, rule, ...row }) => ({
      ...row,
      at: at.toISOString(),
      throughClaude: row.tokenId !== null,
      throughGithub: onGithub,
      rule: showRule(
        ctx,
        inside.find((project) => project.id === projectId)!,
        rule,
      ),
      project: projectKey,
      issue: issue && {
        key: `${projectKey}-${issue.number}`,
        type: issue.type,
        title: issue.title,
      },
    })),
    next: rows.length > limit ? shown.at(-1)!.id : null,
  };
}

/** Changes from GitHub carry the person who connected it, and those by a rule the one it acts for, but
 * neither made them. */
const through = {
  everyone: undefined,
  claude: isNotNull(activity.accessTokenId),
  github: isNotNull(activity.githubInstallationId),
  rule: isNotNull(activity.automationRuleId),
  people: and(
    isNull(activity.accessTokenId),
    isNull(activity.githubInstallationId),
    isNull(activity.automationRuleId),
  ),
};

const kinds = {
  any: undefined,
  time: sql`split_part(${activity.action}, '.', 1) in ('time', 'timesheet')`,
  created: inArray(activity.action, ['issue.created', 'project.created', 'sprint.created']),
  status: and(eq(activity.action, 'issue.updated'), eq(activity.field, 'status')),
  details: or(
    and(eq(activity.action, 'issue.updated'), ne(activity.field, 'status')),
    inArray(activity.action, ['project.renamed', 'project.time_settings', 'project.ticket_check']),
    sql`split_part(${activity.action}, '.', 1) in ('member', 'development', 'rule')`,
    inArray(activity.action, ['sprint.updated', 'sprint.started', 'sprint.completed']),
    inArray(activity.action, ['board.changed', 'workflow.changed']),
  ),
  comments: sql`${activity.action} like 'comment.%'`,
  archived: sql`split_part(${activity.action}, '.', 2) in ('archived', 'restored')`,
};

export async function getProjectActivity(
  ctx: Ctx,
  key: string,
  { by, change, days, limit, after }: z.infer<typeof projectActivityQuery>,
) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    const where = [
      eq(activity.projectId, project.id),
      visibleHistory(ctx, [project]),
      through[by],
      kinds[change],
      days ? sql`${activity.createdAt} > now() - make_interval(days => ${days})` : undefined,
    ];
    return selectChanges(tx, ctx, [project], where, { limit, after });
  });
}

/** The latest of what Claude did for you, in every project you can open. */
export const getClaudeChanges = (ctx: Ctx, limit: number) =>
  searchChanges(ctx, { actor: ctx.userId, via: 'claude', limit });

export type ChangeSearch = {
  project?: string | undefined;
  issue?: string | undefined;
  actor?: string | undefined;
  via?: 'claude' | 'web' | 'github' | 'rule' | undefined;
  since?: string | undefined;
  limit: number;
  cursor?: string | undefined;
};

/** Changes in every project this person can open, by names instead of ids. */
export async function searchChanges(ctx: Ctx, input: ChangeSearch) {
  return withWorkspace(ctx, async (tx) => {
    const inside = input.project
      ? [await findProject(tx, ctx, await findProjectKey(tx, ctx, input.project))]
      : await visibleProjects(tx, ctx);
    const ids = inside.map((project) => project.id);
    const where: (SQL | undefined)[] = [
      ids.length > 0 ? inArray(activity.projectId, ids) : sql`false`,
      visibleHistory(ctx, inside),
      through[input.via === 'web' ? 'people' : (input.via ?? 'everyone')],
    ];
    if (input.issue) {
      where.push(eq(activity.issueId, (await findIssue(tx, ctx, input.issue)).issue.id));
    }
    if (input.actor) {
      const person = await findPerson(tx, ctx, 'actor', input.actor, { includeFormer: true });
      where.push(eq(activity.actorId, person.id));
    }
    if (input.since) {
      where.push(sql`${activity.createdAt} >= ${await findMoment(tx, 'since', input.since)}`);
    }
    const after = input.cursor;
    if (after && !z.uuid().safeParse(after).success) {
      throw invalid({ cursor: 'Use the next_cursor from the last answer, unchanged.' });
    }
    return selectChanges(tx, ctx, inside, where, { limit: input.limit, after });
  });
}
