import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { issues, sprintDays, sprints, statuses, workspaces } from '../db/schema.js';

export type SprintRow = typeof sprints.$inferSelect;

/**
 * Sprints with their issues and points by status. Subtasks and epics have no sprint of their own, so
 * they never count. A completed sprint keeps the points it ended with, including what was then moved
 * out, and later changes to its issues don't alter them.
 */
export async function summarise(tx: Tx, where: SQL | undefined, order: SQL[] = []) {
  const found = await tx
    .select({
      sprint: sprints,
      daysLeft: sql<number>`${sprints.endsOn} - (now() at time zone ${workspaces.timeZone})::date`,
      last: sql<{ total: number; done: number } | null>`(
        select json_build_object('total', d.points_total, 'done', d.points_done)
        from ${sprintDays} d where d.sprint_id = ${sprints.id} order by d.day desc limit 1)`,
    })
    .from(sprints)
    .innerJoin(workspaces, eq(workspaces.id, sprints.workspaceId))
    .where(where)
    .orderBy(...order);
  if (found.length === 0) return [];
  const counted = await tx
    .select({
      sprintId: sprints.id,
      id: statuses.id,
      name: statuses.name,
      category: statuses.category,
      issues: sql<number>`count(${issues.id})::int`,
      points: sql<number>`coalesce(sum(${issues.points}), 0)::int`,
    })
    .from(sprints)
    .innerJoin(statuses, eq(statuses.projectId, sprints.projectId))
    .leftJoin(
      issues,
      and(
        eq(issues.sprintId, sprints.id),
        eq(issues.statusId, statuses.id),
        isNull(issues.archivedAt),
      ),
    )
    .where(
      inArray(
        sprints.id,
        found.map((row) => row.sprint.id),
      ),
    )
    .groupBy(sprints.id, statuses.id)
    .orderBy(asc(statuses.position));
  return found.map(({ sprint, daysLeft, last }) => {
    const byStatus = counted.filter((row) => row.sprintId === sprint.id);
    const sum = (rows: typeof byStatus, field: 'issues' | 'points') =>
      rows.reduce((total, row) => total + row[field], 0);
    const done = byStatus.filter((row) => row.category === 'done');
    const now = { total: sum(byStatus, 'points'), done: sum(done, 'points') };
    return {
      id: sprint.id,
      projectId: sprint.projectId,
      name: sprint.name,
      goal: sprint.goal,
      state: sprint.state,
      startsOn: sprint.startsOn,
      endsOn: sprint.endsOn,
      completedAt: sprint.completedAt?.toISOString() ?? null,
      daysLeft: sprint.state === 'active' ? daysLeft : null,
      issues: sum(byStatus, 'issues'),
      points: sprint.state === 'completed' && last ? last : now,
      statuses: byStatus.map(({ id, name, category, issues: count, points }) => ({
        id,
        name,
        category,
        issues: count,
        points,
      })),
    };
  });
}
export type SprintSummary = Awaited<ReturnType<typeof summarise>>[number];
