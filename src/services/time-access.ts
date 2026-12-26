import { and, asc, eq, gte, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { activity, issues, timeEntries, users } from '../db/schema.js';
import type { Ctx } from './context.js';
import { can, type ProjectAccess } from './permissions.js';

/*
 * Who may see time. Every query that reads time entries or their history uses one of these functions,
 * so a project's setting holds on screens, in history, in exports and for Claude. A test checks that
 * no other service reads the tables.
 */

type Project = ProjectAccess & { id: string };

/** Whether they see everyone's time, or everyone's since the project began to share it. */
export const seesTeam = (ctx: Ctx, project: ProjectAccess) =>
  can(ctx, 'time.read_all', project) || can(ctx, 'time.read_shared', project);

/**
 * Which time entries of a project this person may see. Sharing covers what was logged from the moment
 * it was turned on. What came before stays private, because people logged it on that understanding.
 */
export function visibleTime(ctx: Ctx, project: ProjectAccess): SQL {
  if (can(ctx, 'time.read_all', project)) return sql`true`;
  if (!can(ctx, 'time.log_own', project)) return sql`false`;
  const own = eq(timeEntries.userId, ctx.userId);
  return project.timeSharedFrom && can(ctx, 'time.read_shared', project)
    ? or(own, gte(timeEntries.createdAt, project.timeSharedFrom))!
    : own;
}

/** The same for several projects. For queries that join issues. */
export const visibleTimeIn = (ctx: Ctx, projects: Project[]): SQL =>
  or(...projects.map((p) => and(eq(issues.projectId, p.id), visibleTime(ctx, p)))) ?? sql`false`;

/** For lists of history. Leaves out changes to time, timesheets, pull requests and rules that this person may not see. */
export function visibleHistory(ctx: Ctx, projects: Project[]): SQL {
  const value = (name: string) =>
    sql`coalesce(${activity.newValue}->>${name}, ${activity.oldValue}->>${name})::uuid`;
  return or(
    sql`split_part(${activity.action}, '.', 1) not in ('time', 'timesheet', 'development', 'rule')`,
    ...projects.map((project) =>
      and(
        eq(activity.projectId, project.id),
        or(
          can(ctx, 'development.view', project)
            ? sql`${activity.action} like 'development.%'`
            : undefined,
          can(ctx, 'automation.view', project) ? sql`${activity.action} like 'rule.%'` : undefined,
          sql`${activity.action} like 'time.%' and exists (select 1 from ${timeEntries}
            where ${timeEntries.id} = ${value('entryId')} and ${visibleTime(ctx, project)})`,
          sql`${activity.action} like 'timesheet.%' and ${
            can(ctx, 'time.read_all', project)
              ? sql`true`
              : can(ctx, 'time.log_own', project)
                ? sql`${value('userId')} = ${ctx.userId}`
                : sql`false`
          }`,
        ),
      ),
    ),
  )!;
}

/** The time on an issue and its subtasks. For queries that select from issues. */
export const minutesOnIssue = sql<number>`(
  select coalesce(sum(te.minutes), 0)::int from time_entries te join issues c on c.id = te.issue_id
  where te.removed_at is null
    and (c.id = ${issues}.id or (c.parent_id = ${issues}.id and c.type = 'subtask')))`;

/**
 * What the Time panel of an issue shows. Everyone who can log time sees the total. It names only
 * people whose entries they may see, and "others" is the rest of the total.
 */
export async function timeOnIssue(tx: Tx, ctx: Ctx, project: Project, issueId: string) {
  if (!can(ctx, 'time.log_own', project)) return null;
  const rows = await tx
    .select({
      id: users.id,
      name: users.name,
      own: sql<number>`coalesce(sum(${timeEntries.minutes}) filter (where ${issues.id} = ${issueId}), 0)::int`,
      minutes: sql<number>`sum(${timeEntries.minutes})::int`,
      seen: sql<number>`coalesce(sum(${timeEntries.minutes}) filter (where ${visibleTime(ctx, project)}), 0)::int`,
    })
    .from(timeEntries)
    .innerJoin(issues, eq(issues.id, timeEntries.issueId))
    .innerJoin(users, eq(users.id, timeEntries.userId))
    .where(
      and(
        isNull(timeEntries.removedAt),
        or(eq(issues.id, issueId), and(eq(issues.parentId, issueId), eq(issues.type, 'subtask'))),
      ),
    )
    .groupBy(users.id)
    .orderBy(asc(sql`lower(${users.name})`), asc(users.id));
  const sum = (field: 'own' | 'minutes' | 'seen') =>
    rows.reduce((total, row) => total + row[field], 0);
  return {
    minutes: sum('minutes'),
    onSubtasks: sum('minutes') - sum('own'),
    people: rows
      .filter((row) => row.seen > 0)
      .map((row) => ({ id: row.id, name: row.name, minutes: row.seen })),
    others: sum('minutes') - sum('seen'),
  };
}

/**
 * All the time on each of these issues and their subtasks, for someone who sees the team's time. An
 * issue is left out when any of it is hidden from them, because a part would look like the whole.
 */
export async function teamMinutes(tx: Tx, ctx: Ctx, project: Project, issueIds: string[]) {
  const minutes = new Map<string, number>();
  if (issueIds.length === 0 || !seesTeam(ctx, project)) return minutes;
  const rows = await tx
    .select({
      id: issues.id,
      parentId: sql<
        string | null
      >`case when ${issues.type} = 'subtask' then ${issues.parentId} end`,
      minutes: sql<number>`sum(${timeEntries.minutes})::int`,
      whole: sql<boolean>`bool_and(${visibleTime(ctx, project)})`,
    })
    .from(timeEntries)
    .innerJoin(issues, eq(issues.id, timeEntries.issueId))
    .where(
      and(
        isNull(timeEntries.removedAt),
        or(
          inArray(issues.id, issueIds),
          and(inArray(issues.parentId, issueIds), eq(issues.type, 'subtask')),
        ),
      ),
    )
    .groupBy(issues.id);
  for (const id of issueIds) {
    const own = rows.filter((row) => row.id === id || row.parentId === id);
    if (own.length === 0 || own.some((row) => !row.whole)) continue;
    minutes.set(
      id,
      own.reduce((total, row) => total + row.minutes, 0),
    );
  }
  return minutes;
}
