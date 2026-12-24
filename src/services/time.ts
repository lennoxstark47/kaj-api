import { and, asc, desc, eq, gte, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { logTimeBody, updateTimeBody } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import { issues, projectMembers, projects, timeEntries, users } from '../db/schema.js';
import { record } from './activity.js';
import { addDays, daysBetween, mondayOf, todayIn } from './calendar.js';
import type { Ctx } from './context.js';
import { toCsv } from './csv.js';
import { AppError, conflict, invalid, notFound } from './errors.js';
import { findIssue, readKey } from './issue-views.js';
import { findPerson, findProjectKey, visibleProjects } from './names.js';
import { can, requirePermission } from './permissions.js';
import { findProject, type FoundProject } from './projects.js';
import { once } from './request-keys.js';
import { minutesOnIssue, visibleTimeIn } from './time-access.js';
import {
  approvers,
  isLocked,
  openSheets,
  requireOpenWeeks,
  sheetsFor,
  waitingWeeks,
} from './timesheets.js';

type EntryRow = typeof timeEntries.$inferSelect;

/** Time entries that were not removed. Always add who may see them, from time-access.ts. */
const selectEntries = (tx: Tx) =>
  tx
    .select({
      id: timeEntries.id,
      minutes: timeEntries.minutes,
      workedOn: timeEntries.workedOn,
      note: timeEntries.note,
      createdAt: timeEntries.createdAt,
      accessTokenId: timeEntries.accessTokenId,
      person: { id: users.id, name: users.name },
      projectId: projects.id,
      projectKey: projects.key,
      issue: { number: issues.number, title: issues.title, type: issues.type },
    })
    .from(timeEntries)
    .innerJoin(issues, eq(issues.id, timeEntries.issueId))
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .innerJoin(users, eq(users.id, timeEntries.userId))
    .$dynamic();

const newestFirst = [desc(timeEntries.workedOn), desc(timeEntries.createdAt), desc(timeEntries.id)];

type Listed = Awaited<ReturnType<typeof selectEntries>>[number];
const showEntry = (ctx: Ctx, row: Listed) => ({
  id: row.id,
  person: row.person,
  issue: {
    key: `${row.projectKey}-${row.issue.number}`,
    title: row.issue.title,
    type: row.issue.type,
  },
  minutes: row.minutes,
  workedOn: row.workedOn,
  note: row.note,
  createdAt: row.createdAt.toISOString(),
  throughClaude: row.accessTokenId !== null,
  own: row.person.id === ctx.userId,
});

/** The entry, and what is now logged on its issue. Anyone who can log time may know the total. */
async function describeEntry(tx: Tx, ctx: Ctx, id: string) {
  const [row] = await selectEntries(tx).where(eq(timeEntries.id, id));
  const [total] = await tx
    .select({ minutes: minutesOnIssue, estimateMinutes: issues.estimateMinutes })
    .from(issues)
    .innerJoin(timeEntries, eq(timeEntries.issueId, issues.id))
    .where(eq(timeEntries.id, id));
  return { entry: showEntry(ctx, row!), logged: total! };
}

async function requirePast(tx: Tx, day: string) {
  if (day > (await todayIn(tx))) {
    throw invalid({ workedOn: "Choose today or an earlier day. Time can't be logged ahead." });
  }
}

type NewTime = z.infer<typeof logTimeBody>;
export const logTime = (ctx: Ctx, key: string, input: NewTime) =>
  withWorkspace(ctx, (tx) => logIn(tx, ctx, key, input));

/** For Claude, which may repeat a request when it got no answer. */
export const logTimeOnce = (
  ctx: Ctx,
  { requestId, ...input }: NewTime & { key: string; requestId?: string | undefined },
) =>
  withWorkspace(ctx, (tx) =>
    once(tx, ctx, requestId, { tool: 'log_time', input }, () => logIn(tx, ctx, input.key, input)),
  );

/** Always for the person asking. Nobody can log time for someone else. */
async function logIn(tx: Tx, ctx: Ctx, key: string, { minutes, workedOn, note }: NewTime) {
  const { project, issue } = await findIssue(tx, ctx, key, { lock: 'share' });
  requirePermission(ctx, 'time.log_own', project);
  requireNotArchived(project, issue);
  const day = workedOn ?? (await todayIn(tx));
  await requirePast(tx, day);
  await requireOpenWeeks(tx, ctx, project, ctx.userId, [day]);
  const [entry] = await tx
    .insert(timeEntries)
    .values({
      workspaceId: ctx.workspaceId,
      issueId: issue.id,
      userId: ctx.userId,
      minutes,
      workedOn: day,
      note: note ?? '',
      accessTokenId: ctx.accessTokenId,
      // Sharing compares this with the moment it was turned on, so it must be the time after the
      // project was locked, not when the transaction began.
      createdAt: sql`clock_timestamp()`,
    })
    .returning();
  await record(tx, ctx, {
    projectId: project.id,
    issueId: issue.id,
    action: 'time.logged',
    newValue: summary(entry!),
  });
  return describeEntry(tx, ctx, entry!.id);
}

const summary = ({ id, userId, minutes, workedOn }: EntryRow) => ({
  entryId: id,
  userId,
  minutes,
  workedOn,
});

function requireNotArchived(
  project: { archivedAt: Date | null },
  issue: { archivedAt: Date | null },
) {
  if (issue.archivedAt || project.archivedAt) {
    throw conflict('issue_archived', 'This is archived. Restore it before changing its time.');
  }
}

/**
 * The entry, locked, for someone who may change it: the person it belongs to, or whoever may correct
 * other people's time. An entry that they may not see looks missing.
 */
async function openEntry(tx: Tx, ctx: Ctx, id: string) {
  const missing = () => notFound('This time entry');
  const [found] = await tx
    .select({ entry: timeEntries, issue: issues, projectKey: projects.key })
    .from(timeEntries)
    .innerJoin(issues, eq(issues.id, timeEntries.issueId))
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .where(eq(timeEntries.id, id))
    .for('update', { of: timeEntries });
  if (!found) throw missing();
  const { entry, issue } = found;
  const project = await findProject(tx, ctx, found.projectKey, {
    lock: 'share',
    what: 'This time entry',
  });
  const own = entry.userId === ctx.userId;
  // A person who became a viewer knows about their own time, but can't change it any more.
  if (!own) {
    const [seen] = await tx
      .select({ id: timeEntries.id })
      .from(timeEntries)
      .innerJoin(issues, eq(issues.id, timeEntries.issueId))
      .where(and(eq(timeEntries.id, id), visibleTimeIn(ctx, [project])));
    if (!seen) throw missing();
  }
  // Nobody can correct someone else's time through Claude, so don't say which role could.
  if (!own && ctx.accessTokenId) {
    throw new AppError(
      403,
      'own_time_only',
      "Claude can only change your own time. A project manager can correct someone else's in the web app.",
    );
  }
  requirePermission(ctx, own ? 'time.log_own' : 'time.correct', project);
  requireNotArchived(project, issue);
  return { entry, issue, project };
}

/** Changes, removes or restores an entry. Each is kept in history, and an entry is never erased. */
export const updateTime = (
  ctx: Ctx,
  id: string,
  changes: z.infer<typeof updateTimeBody> & { removed?: boolean | undefined },
) =>
  withWorkspace(ctx, async (tx) => {
    const { entry, issue, project } = await openEntry(tx, ctx, id);
    const removed = changes.removed ?? entry.removedAt !== null;
    const wasRemoved = entry.removedAt !== null;
    if (wasRemoved && removed) {
      if (changes.removed) return describeEntry(tx, ctx, id);
      throw notFound('This time entry');
    }
    const next = {
      minutes: changes.minutes ?? entry.minutes,
      workedOn: changes.workedOn ?? entry.workedOn,
      note: changes.note ?? entry.note,
    };
    const fields = (['minutes', 'workedOn', 'note'] as const).filter(
      (field) => next[field] !== entry[field],
    );
    if (fields.length === 0 && removed === wasRemoved) return describeEntry(tx, ctx, id);
    if (next.workedOn !== entry.workedOn) await requirePast(tx, next.workedOn);
    await requireOpenWeeks(tx, ctx, project, entry.userId, [entry.workedOn, next.workedOn]);
    await tx
      .update(timeEntries)
      .set({ ...next, updatedBy: ctx.userId, removedAt: removed ? new Date() : null })
      .where(eq(timeEntries.id, id));
    const about = { projectId: project.id, issueId: issue.id };
    const whose = { entryId: id, userId: entry.userId };
    for (const field of fields) {
      await record(tx, ctx, {
        ...about,
        action: 'time.changed',
        field,
        oldValue: { ...whose, value: entry[field] },
        newValue: { ...whose, value: next[field] },
      });
    }
    if (removed !== wasRemoved) {
      const value = summary({ ...entry, ...next });
      await record(tx, ctx, {
        ...about,
        action: removed ? 'time.removed' : 'time.restored',
        ...(removed ? { oldValue: value } : { newValue: value }),
      });
    }
    return describeEntry(tx, ctx, id);
  });

export async function removeTime(ctx: Ctx, id: string) {
  await updateTime(ctx, id, { removed: true });
}

const between = (from: string | undefined, to: string | undefined) => [
  isNull(timeEntries.removedAt),
  from ? gte(timeEntries.workedOn, from) : undefined,
  to ? lte(timeEntries.workedOn, to) : undefined,
];

/** What the Time tab shows for a week: a table by person and issue, the entries, and week statuses. */
export async function getWeek(
  ctx: Ctx,
  key: string,
  { week: day, person }: { week?: string | undefined; person?: string | undefined },
) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    requirePermission(ctx, 'time.log_own', project);
    const today = await todayIn(tx);
    const week = mondayOf(day ?? today);
    const seesAll = can(ctx, 'time.read_all', project);
    const only = person === 'me' ? ctx.userId : person;
    const rows = await selectEntries(tx)
      .where(
        and(
          visibleTimeIn(ctx, [project]),
          ...between(week, addDays(week, 6)),
          only ? eq(users.id, only) : undefined,
        ),
      )
      .orderBy(desc(timeEntries.createdAt), desc(timeEntries.id));

    const sheets = project.timesheetApproval
      ? await sheetsFor(tx, [project.id], [week], seesAll ? undefined : ctx.userId)
      : [];
    const members = await tx
      .select({ id: users.id, name: users.name, role: projectMembers.role })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(eq(projectMembers.projectId, project.id));
    // Managers also see who has logged nothing. A developer doesn't: someone's earlier time may be
    // private, and a row of zeros would be wrong.
    const people = new Map<string, { id: string; name: string }>();
    for (const { role, ...row } of members) {
      const logs = can({ workspaceRole: 'member' }, 'time.log_own', { role, timeSharedFrom: null });
      if (row.id === ctx.userId || (seesAll && logs)) people.set(row.id, row);
    }
    for (const row of rows) people.set(row.person.id, row.person);
    for (const { sheet, person } of sheets) people.set(sheet.userId, person);

    const daysOf = (some: Listed[]) => {
      const days = Array.from({ length: 7 }, () => 0);
      for (const row of some) days[daysBetween(week, row.workedOn)]! += row.minutes;
      return days;
    };
    const sum = (days: number[]) => days.reduce((total, minutes) => total + minutes, 0);
    const show = [...people.values()]
      .filter(({ id }) => !only || id === only)
      .sort(
        (a, b) =>
          Number(b.id === ctx.userId) - Number(a.id === ctx.userId) || a.name.localeCompare(b.name),
      )
      .map((row) => {
        const theirs = rows.filter((entry) => entry.person.id === row.id);
        const days = daysOf(theirs);
        const found = sheets.find(({ sheet }) => sheet.userId === row.id);
        return {
          person: row,
          own: row.id === ctx.userId,
          days,
          minutes: sum(days),
          issues: [...new Set(theirs.map((entry) => entry.issue.number))]
            .sort((a, b) => a - b)
            .map((number) => {
              const some = theirs.filter((entry) => entry.issue.number === number);
              const { issue } = showEntry(ctx, some[0]!);
              return { ...issue, days: daysOf(some), minutes: sum(daysOf(some)) };
            }),
          sheet:
            project.timesheetApproval && (seesAll || row.id === ctx.userId)
              ? showSheet(found)
              : null,
        };
      });
    const corrects = can(ctx, 'time.correct', project);
    const locked = (userId: string) =>
      isLocked(project, sheets.find(({ sheet }) => sheet.userId === userId)?.sheet.status);
    const decides = project.timesheetApproval && can(ctx, 'timesheet.decide', project);
    const may = project.timesheetApproval ? await approvers(tx, project) : [];
    return {
      week,
      today,
      /** Whose time this person sees here. */
      sees: seesAll
        ? ('all' as const)
        : project.timeSharedFrom
          ? ('shared' as const)
          : ('own' as const),
      sharedFrom: project.timeSharedFrom?.toISOString() ?? null,
      approval: project.timesheetApproval,
      people: show,
      days: daysOf(rows),
      minutes: sum(daysOf(rows)),
      entries: rows.map((row) => ({
        ...showEntry(ctx, row),
        canChange:
          (row.person.id === ctx.userId || corrects) &&
          !project.archivedAt &&
          !locked(row.person.id),
      })),
      approvers: may.filter(({ id }) => id !== ctx.userId),
      /** Own weeks that are waiting for an answer, or came back. */
      ownWeeks: project.timesheetApproval ? await openSheets(tx, project.id, ctx.userId) : [],
      /** Weeks with timesheets that this person can decide. */
      waiting: decides ? await waitingWeeks(tx, project.id, ctx.userId) : [],
    };
  });
}

type FoundSheet = Awaited<ReturnType<typeof sheetsFor>>[number] | undefined;
const showSheet = (found: FoundSheet) => ({
  status: found?.sheet.status ?? ('open' as const),
  submittedAt: found?.sheet.submittedAt?.toISOString() ?? null,
  decidedBy: found?.decider ?? null,
  decidedAt: found?.sheet.decidedAt?.toISOString() ?? null,
  reason: found?.sheet.reason ?? null,
});

const sayStatus = {
  open: 'Not submitted',
  submitted: 'Submitted',
  approved: 'Approved',
  returned: 'Returned',
};

/** Every entry between two days as CSV, for people who may read all of a project's time. */
export async function exportTime(
  ctx: Ctx,
  key: string,
  { from, to, person }: { from: string; to: string; person?: string | undefined },
) {
  if (to < from) throw invalid({ to: 'The end is before the start.' });
  if (daysBetween(from, to) > 366) throw invalid({ to: 'Export a year or less at a time.' });
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    requirePermission(ctx, 'time.read_all', project);
    const rows = await selectEntries(tx)
      .where(
        and(
          visibleTimeIn(ctx, [project]),
          ...between(from, to),
          person ? eq(users.id, person) : undefined,
        ),
      )
      .orderBy(asc(timeEntries.workedOn), asc(sql`lower(${users.name})`), asc(issues.number));
    const status = await statusOf(tx, ctx, [project], rows);
    return {
      name: `${project.key} time ${from} to ${to}.csv`,
      text: toCsv([
        [
          'Date',
          'Person',
          'Issue',
          'Title',
          'Hours',
          'Note',
          'Through Claude',
          'Week of',
          'Week status',
        ],
        ...rows.map((row) => [
          row.workedOn,
          row.person.name,
          `${row.projectKey}-${row.issue.number}`,
          row.issue.title,
          // As a number, so a spreadsheet can add them up.
          Math.round((row.minutes / 60) * 100) / 100,
          row.note,
          row.accessTokenId ? 'Yes' : 'No',
          mondayOf(row.workedOn),
          project.timesheetApproval ? sayStatus[status(row) ?? 'open'] : 'Approval is off',
        ]),
      ]),
    };
  });
}

/** The status of the week each entry is in. Empty where approval is off, or when it isn't theirs to see. */
async function statusOf(tx: Tx, ctx: Ctx, inside: SomeProject[], rows: Listed[]) {
  const using = inside.filter((project) => project.timesheetApproval);
  const weeks = [...new Set(rows.map((row) => mondayOf(row.workedOn)))];
  const sheets = await sheetsFor(
    tx,
    using.map((project) => project.id),
    weeks,
  );
  return (row: Listed) => {
    const project = using.find(({ id }) => id === row.projectId);
    if (!project) return null;
    if (row.person.id !== ctx.userId && !can(ctx, 'time.read_all', project)) return null;
    const found = sheets.find(
      ({ sheet }) =>
        sheet.projectId === row.projectId &&
        sheet.userId === row.person.id &&
        sheet.weekStart === mondayOf(row.workedOn),
    );
    return found?.sheet.status ?? 'open';
  };
}
type SomeProject = Pick<
  FoundProject,
  'id' | 'key' | 'role' | 'timeSharedFrom' | 'timesheetApproval'
>;

export type TimeSearch = {
  project?: string | undefined;
  issue?: string | undefined;
  person?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  groupBy?: 'person' | 'issue' | 'day' | 'week' | undefined;
  limit: number;
  cursor?: string | undefined;
};

/** Time in every project where this person can log it, by names instead of ids. */
export async function searchTime(ctx: Ctx, input: TimeSearch) {
  const offset =
    input.cursor === undefined ? 0 : Number(/^after-(\d{1,7})$/.exec(input.cursor)?.[1]);
  if (Number.isNaN(offset)) {
    throw invalid({ cursor: 'Use the next_cursor from the last answer, unchanged.' });
  }
  return withWorkspace(ctx, async (tx) => {
    let inside: SomeProject[];
    const where: (SQL | undefined)[] = [];
    if (input.issue) {
      const { project, issue } = await findIssue(tx, ctx, input.issue);
      if (
        input.project &&
        (await findProjectKey(tx, ctx, input.project)) !== readKey(input.issue)?.project
      ) {
        throw invalid({ issue: `${input.issue} is not in ${input.project}.` });
      }
      requirePermission(ctx, 'time.log_own', project);
      inside = [project];
      where.push(
        or(eq(issues.id, issue.id), and(eq(issues.parentId, issue.id), eq(issues.type, 'subtask'))),
      );
    } else if (input.project) {
      const project = await findProject(tx, ctx, await findProjectKey(tx, ctx, input.project));
      requirePermission(ctx, 'time.log_own', project);
      inside = [project];
    } else {
      inside = (await visibleProjects(tx, ctx)).filter((p) => can(ctx, 'time.log_own', p));
    }
    const person = input.person
      ? await findPerson(tx, ctx, 'person', input.person, { includeFormer: true })
      : null;
    if (person) where.push(eq(users.id, person.id));
    where.push(visibleTimeIn(ctx, inside), ...between(input.from, input.to));

    const entries = await selectEntries(tx)
      .where(and(...where))
      .orderBy(...newestFirst)
      .limit(input.limit + 1)
      .offset(offset);
    const shown = entries.slice(0, input.limit);
    const week = sql<string>`(date_trunc('week', ${timeEntries.workedOn}::timestamp)::date)::text`;
    const groups = {
      person: { name: sql<string>`${users.name}`, by: [users.id] },
      issue: {
        name: sql<string>`${projects.key} || '-' || ${issues.number}`,
        by: [projects.key, issues.number],
      },
      day: { name: sql<string>`${timeEntries.workedOn}::text`, by: [timeEntries.workedOn] },
      week: { name: week, by: [week] },
    };
    const totals = (name: SQL<string>) =>
      tx
        .select({ name, minutes: sql<number>`coalesce(sum(${timeEntries.minutes}), 0)::int` })
        .from(timeEntries)
        .innerJoin(issues, eq(issues.id, timeEntries.issueId))
        .innerJoin(projects, eq(projects.id, issues.projectId))
        .innerJoin(users, eq(users.id, timeEntries.userId))
        .where(and(...where))
        .$dynamic();
    const [all] = await totals(sql`'all'`);
    const group = input.groupBy && groups[input.groupBy];
    const grouped = group
      ? await totals(group.name)
          .groupBy(...group.by)
          .orderBy(sql`1`)
      : null;
    const status = await statusOf(tx, ctx, inside, shown);
    // Someone else's time that they can't see. Never say whether there is any.
    const hidden =
      person?.id === ctx.userId
        ? []
        : inside
            .filter((project) => !can(ctx, 'time.read_all', project))
            .map(({ key, timeSharedFrom }) => ({ key, sharedFrom: timeSharedFrom }));
    return {
      entries: shown.map((row) => ({ ...showEntry(ctx, row), weekStatus: status(row) })),
      minutes: all!.minutes,
      groups: grouped,
      next: entries.length > input.limit ? `after-${offset + input.limit}` : null,
      hidden,
    };
  });
}
