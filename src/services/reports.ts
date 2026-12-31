import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { withWorkspace, type Tx } from '../db/client.js';
import {
  issues,
  projectMembers,
  sprintDays,
  sprints,
  statuses,
  timeEntries,
  users,
} from '../db/schema.js';
import { addDays, daysBetween, todayIn } from './calendar.js';
import type { Ctx } from './context.js';
import { toCsv } from './csv.js';
import { AppError, notFound } from './errors.js';
import { parents, readKey } from './issue-views.js';
import { findProjectKey, findSprints } from './names.js';
import { can, requirePermission } from './permissions.js';
import { findProject, type FoundProject } from './projects.js';
import { summarise } from './sprint-views.js';
import { visibleTimeIn } from './time-access.js';

/*
 * The figures behind the Reports screen and get_report, worked out in one place so they always agree.
 *
 * - Points and issues are stories, tasks and bugs. Archived ones are left out.
 * - Time is everything ever logged on the sprint's issues and their subtasks, because that is what an
 *   estimate is compared with. By issue and by person it adds up to the same total.
 * - The plan is a straight line, from the points on the first day to none on the last.
 * - When a sprint is completed, unfinished issues move out of it. Its points come from the last day.
 *   What is shown by issue is then about the finished ones.
 */

export type ReportFilter = {
  /** The id of a sprint, or "current". */
  sprint: string;
  /** Issues assigned to this person, or to nobody for "none". */
  person?: string | undefined;
  /** The key of an epic. */
  epic?: string | undefined;
};

const assignees = alias(users, 'assignees');
/** How many finished sprints the average covers. */
const recent = 4;

export const getReport = (ctx: Ctx, key: string, filter: ReportFilter) =>
  withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    requirePermission(ctx, 'report.view', project);
    return reportIn(tx, ctx, project, filter);
  });

/** For Claude: the project and sprint by name, and who to ask when the role doesn't allow it. */
export const getNamedReport = (ctx: Ctx, input: { project: string; sprint?: string | undefined }) =>
  withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, await findProjectKey(tx, ctx, input.project));
    if (!can(ctx, 'report.view', project)) {
      const own = can(ctx, 'time.log_own', project) ? ' and `list_time` for your own time' : '';
      throw new AppError(
        403,
        'reports_for_managers',
        `Reports are for project managers of ${project.key}. You can use \`search_issues\` for sprint progress${own}.`,
      );
    }
    const wanted = input.sprint ?? 'current';
    const found =
      wanted.trim().toLowerCase() === 'current'
        ? null
        : (await findSprints(tx, project, 'sprint', wanted))[0]!.id;
    return {
      key: project.key,
      ...(await reportIn(tx, ctx, project, { sprint: found ?? 'current' })),
    };
  });

async function reportIn(tx: Tx, ctx: Ctx, project: FoundProject, filter: ReportFilter) {
  const today = await todayIn(tx);
  const [sprint] = await summarise(
    tx,
    and(
      eq(sprints.projectId, project.id),
      filter.sprint === 'current' ? eq(sprints.state, 'active') : eq(sprints.id, filter.sprint),
    ),
  );
  const speed = await velocity(tx, project.id);
  if (!sprint) {
    if (filter.sprint !== 'current') throw notFound('This sprint');
    return {
      sprint: null,
      today,
      progress: null,
      burndown: null,
      status: [],
      time: [],
      velocity: speed,
      workload: [],
    };
  }

  const epic = filter.epic === undefined ? undefined : readKey(filter.epic);
  const filtered = filter.person !== undefined || filter.epic !== undefined;
  const inEpic = filter.epic
    ? epic?.project === project.key
      ? eq(parents.number, epic.number)
      : sql`false`
    : undefined;
  const all = await tx
    .select({
      id: issues.id,
      number: issues.number,
      title: issues.title,
      type: issues.type,
      points: issues.points,
      estimateMinutes: issues.estimateMinutes,
      status: { id: statuses.id, name: statuses.name, category: statuses.category },
      assignee: { id: assignees.id, name: assignees.name },
    })
    .from(issues)
    .innerJoin(statuses, eq(statuses.id, issues.statusId))
    .leftJoin(assignees, eq(assignees.id, issues.assigneeId))
    .leftJoin(parents, eq(parents.id, issues.parentId))
    .where(and(eq(issues.sprintId, sprint.id), isNull(issues.archivedAt), inEpic))
    .orderBy(asc(issues.number));
  const logged = await timeOf(tx, ctx, project, sprint.id, today);

  const inside = new Set(all.map((issue) => issue.id));
  const minutesOn = (id: string) =>
    logged.filter((row) => row.issueId === id).reduce((total, row) => total + row.minutes, 0);
  const shown = all
    .filter(
      ({ assignee }) =>
        filter.person === undefined ||
        (filter.person === 'none' ? assignee === null : assignee?.id === filter.person),
    )
    .map(({ id, number, ...issue }) => ({
      key: `${project.key}-${number}`,
      ...issue,
      minutes: minutesOn(id),
    }));
  const sum = <T>(rows: T[], of: (row: T) => number | null) =>
    rows.reduce((total, row) => total + (of(row) ?? 0), 0);
  const done = shown.filter((issue) => issue.status.category === 'done');

  const burndown = await burndownOf(tx, sprint, today);
  const now = burndown?.days.findLast((day) => day.left !== null);
  // What was moved out at the end is only known for the whole sprint.
  const partly = filtered && sprint.state === 'completed';
  const over = shown.filter(
    ({ minutes, estimateMinutes }) => estimateMinutes !== null && minutes > estimateMinutes,
  );
  return {
    sprint,
    today,
    progress: {
      points: filtered
        ? {
            total: partly ? null : sum(shown, (issue) => issue.points),
            done: sum(done, (issue) => issue.points),
          }
        : sprint.points,
      issues: { total: shown.length, done: done.length },
      /** About the whole sprint, whatever the filters. */
      left: now?.left ?? null,
      plan: now ? now.plan : null,
      behind: now ? now.left! - now.plan : null,
      minutes: sum(shown, (issue) => issue.minutes),
      estimateMinutes: sum(shown, (issue) => issue.estimateMinutes),
      withoutEstimate: shown.filter((issue) => issue.estimateMinutes === null).length,
      over: over
        .map(({ key, title, minutes, estimateMinutes }) => ({
          key,
          title,
          minutes: minutes - estimateMinutes!,
        }))
        .sort((a, b) => b.minutes - a.minutes),
    },
    burndown,
    status: sprint.statuses.map(({ id, name, category }) => {
      const some = shown.filter((issue) => issue.status.id === id);
      return {
        id,
        name,
        category,
        issues: some.length,
        points: sum(some, (issue) => issue.points),
      };
    }),
    time: [...shown].sort(
      (a, b) =>
        b.minutes - a.minutes ||
        (b.estimateMinutes ?? 0) - (a.estimateMinutes ?? 0) ||
        Number(a.key.split('-')[1]) - Number(b.key.split('-')[1]),
    ),
    velocity: speed,
    workload: await workload(
      tx,
      project.id,
      all,
      logged.filter((row) => inside.has(row.issueId)),
      filter.person,
    ),
  };
}
export type Report = Awaited<ReturnType<typeof reportIn>>;

/** Time on each issue of the sprint by person, with its subtasks. */
async function timeOf(tx: Tx, ctx: Ctx, project: FoundProject, sprintId: string, today: string) {
  const top = sql<string>`case when ${issues.type} = 'subtask' then ${issues.parentId} else ${issues.id} end`;
  return tx
    .select({
      issueId: top,
      person: { id: users.id, name: users.name },
      minutes: sql<number>`sum(${timeEntries.minutes})::int`,
      today: sql<number>`coalesce(sum(${timeEntries.minutes}) filter (where ${timeEntries.workedOn} = ${today}), 0)::int`,
    })
    .from(timeEntries)
    .innerJoin(issues, eq(issues.id, timeEntries.issueId))
    .innerJoin(users, eq(users.id, timeEntries.userId))
    .leftJoin(parents, eq(parents.id, issues.parentId))
    .where(
      and(
        isNull(timeEntries.removedAt),
        visibleTimeIn(ctx, [project]),
        sql`case when ${issues.type} = 'subtask' then ${parents.sprintId} else ${issues.sprintId} end = ${sprintId}`,
      ),
    )
    .groupBy(top, users.id);
}

type Summary = Awaited<ReturnType<typeof summarise>>[number];

/** Points left at the end of each day, and what an even pace would have left. */
async function burndownOf(tx: Tx, sprint: Summary, today: string) {
  const rows = await tx
    .select({ day: sprintDays.day, total: sprintDays.pointsTotal, done: sprintDays.pointsDone })
    .from(sprintDays)
    .where(eq(sprintDays.sprintId, sprint.id))
    .orderBy(asc(sprintDays.day));
  const first = rows[0];
  const last = rows.at(-1);
  if (!first || !last || !sprint.endsOn) return null;
  const start = sprint.startsOn && sprint.startsOn < first.day ? sprint.startsOn : first.day;
  // Days after the last row had no change. The hourly task may not have written them yet.
  const known = sprint.state === 'active' && today > last.day ? today : last.day;
  const end = sprint.endsOn > known ? sprint.endsOn : known;
  const length = daysBetween(start, sprint.endsOn);
  const planOn = (day: string) => {
    const gone = daysBetween(start, day);
    return gone >= length ? 0 : Math.round(first.total * (1 - gone / length));
  };
  let latest: (typeof rows)[number] | undefined;
  const days = Array.from({ length: daysBetween(start, end) + 1 }, (_, index) => {
    const day = addDays(start, index);
    latest = rows.find((row) => row.day === day) ?? latest;
    const now = day <= known ? latest : undefined;
    return {
      day,
      total: now?.total ?? null,
      done: now?.done ?? null,
      left: now ? now.total - now.done : null,
      plan: planOn(day),
    };
  });
  const before = days.findLast((day) => day.day < known && day.total !== null);
  return {
    /** Points in the sprint at the end of its first day. */
    planned: first.total,
    days,
    /** Points added, or taken out when negative, by moving issues or changing their points. */
    added: {
      onLastDay: before ? last.total - before.total! : 0,
      sinceStart: last.total - first.total,
    },
  };
}

/** Points in the last finished sprints when they started, and finished when they ended. */
async function velocity(tx: Tx, projectId: string) {
  // The table is named in full. Drizzle leaves it out when a query has only one, and "id" alone would
  // then be the id of the row in sprint_days.
  const edge = (which: 'asc' | 'desc', column: 'points_total' | 'points_done') =>
    sql<number>`coalesce((select ${sql.raw(`d.${column}`)} from sprint_days d
      where d.sprint_id = ${sprints}.id order by d.day ${sql.raw(which)} limit 1), 0)`;
  const rows = await tx
    .select({
      id: sprints.id,
      name: sprints.name,
      planned: edge('asc', 'points_total'),
      finished: edge('desc', 'points_done'),
    })
    .from(sprints)
    .where(and(eq(sprints.projectId, projectId), eq(sprints.state, 'completed')))
    .orderBy(desc(sprints.completedAt))
    .limit(recent);
  const total = rows.reduce((points, row) => points + row.finished, 0);
  return {
    sprints: rows.reverse(),
    average: rows.length > 0 ? Math.round((total / rows.length) * 10) / 10 : null,
  };
}

type Person = { id: string; name: string } | null;
type SprintIssue = {
  assignee: Person;
  points: number | null;
  status: { category: 'todo' | 'active' | 'done' };
};

/** By open points, so that work can be balanced. Never by hours, which would rank people. */
async function workload(
  tx: Tx,
  projectId: string,
  inSprint: SprintIssue[],
  logged: Awaited<ReturnType<typeof timeOf>>,
  only: string | undefined,
) {
  const members = await tx
    .select({ id: users.id, name: users.name, role: projectMembers.role })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(eq(projectMembers.projectId, projectId));
  const people = new Map<string | null, Person>();
  for (const { role, ...person } of members) {
    const works = can({ workspaceRole: 'member' }, 'issue.write', { role, timeSharedFrom: null });
    if (works) people.set(person.id, person);
  }
  for (const { assignee } of inSprint) people.set(assignee?.id ?? null, assignee);
  for (const { person } of logged) people.set(person.id, person);
  return [...people]
    .filter(([id]) => only === undefined || (only === 'none' ? id === null : id === only))
    .map(([id, person]) => {
      const own = inSprint.filter((issue) => (issue.assignee?.id ?? null) === id);
      const open = own.filter((issue) => issue.status.category !== 'done');
      const time = logged.filter((row) => row.person.id === id);
      return {
        person,
        openIssues: open.length,
        openPoints: open.reduce((total, issue) => total + (issue.points ?? 0), 0),
        doneIssues: own.length - open.length,
        minutes: time.reduce((total, row) => total + row.minutes, 0),
        today: time.reduce((total, row) => total + row.today, 0),
      };
    })
    .sort(
      (a, b) =>
        Number(a.person === null) - Number(b.person === null) ||
        b.openPoints - a.openPoints ||
        a.person!.name.localeCompare(b.person!.name),
    );
}

const inHours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;

/** The issues behind the report, one on each line. */
export async function exportReport(ctx: Ctx, key: string, filter: ReportFilter) {
  const report = await getReport(ctx, key, filter);
  if (!report.sprint) throw notFound('This sprint');
  return {
    name: `${key.toUpperCase()} ${report.sprint.name}.csv`,
    text: toCsv([
      [
        'Issue',
        'Title',
        'Type',
        'Status',
        'Assignee',
        'Story points',
        'Hours logged',
        'Hours estimated',
        'Hours over',
      ],
      ...report.time.map((issue) => [
        issue.key,
        issue.title,
        issue.type,
        issue.status.name,
        issue.assignee?.name ?? '',
        issue.points ?? '',
        inHours(issue.minutes),
        issue.estimateMinutes === null ? '' : inHours(issue.estimateMinutes),
        issue.estimateMinutes === null
          ? ''
          : inHours(Math.max(0, issue.minutes - issue.estimateMinutes)),
      ]),
    ]),
  };
}
