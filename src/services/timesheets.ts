import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { withWorkspace, type Tx } from '../db/client.js';
import { memberships, projectMembers, timesheets, users } from '../db/schema.js';
import { record } from './activity.js';
import { mondayOf, sayDay, todayIn } from './calendar.js';
import type { Ctx } from './context.js';
import { AppError, conflict, notFound } from './errors.js';
import { can, requirePermission } from './permissions.js';
import { findProject, type FoundProject } from './projects.js';

/*
 * A person's week in a project, from Monday to Sunday: open, submitted, then approved or returned.
 * A submitted or approved week is locked. Changing its status and changing the time in it take the
 * same lock, so nothing can slip into a week at the moment it is approved.
 */

const deciders = alias(users, 'deciders');

export type SheetRow = typeof timesheets.$inferSelect;
type Status = SheetRow['status'];

const lockWeek = (tx: Tx, projectId: string, userId: string, week: string) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`week:${projectId}:${userId}:${week}`}, 0))`,
  );

async function findSheet(tx: Tx, projectId: string, userId: string, week: string) {
  const [sheet] = await tx
    .select()
    .from(timesheets)
    .where(
      and(
        eq(timesheets.projectId, projectId),
        eq(timesheets.userId, userId),
        eq(timesheets.weekStart, week),
      ),
    );
  return sheet;
}

export const isLocked = (project: Pick<FoundProject, 'timesheetApproval'>, status?: Status) =>
  project.timesheetApproval && (status === 'submitted' || status === 'approved');

async function setStatus(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  where: { userId: string; week: string },
  change: { action: string } & Partial<typeof timesheets.$inferInsert> & { status: Status },
) {
  const { action, ...set } = change;
  const { userId, week } = where;
  await tx
    .insert(timesheets)
    .values({
      workspaceId: ctx.workspaceId,
      projectId: project.id,
      userId,
      weekStart: week,
      ...set,
    })
    .onConflictDoUpdate({
      target: [timesheets.projectId, timesheets.userId, timesheets.weekStart],
      set,
    });
  await record(tx, ctx, {
    projectId: project.id,
    action,
    newValue: { userId, week, ...(set.reason ? { reason: set.reason } : {}) },
  });
}

/**
 * Must run before any change to a person's time on these days. It locks each week until the
 * transaction ends, and refuses if one is submitted or approved.
 */
export async function requireOpenWeeks(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  userId: string,
  days: string[],
) {
  // In one order, so that two changes can't wait for each other.
  for (const week of [...new Set(days.map(mondayOf))].sort()) {
    await lockWeek(tx, project.id, userId, week);
    const sheet = await findSheet(tx, project.id, userId, week);
    if (sheet?.status !== 'submitted' && sheet?.status !== 'approved') continue;
    if (project.timesheetApproval) throw weekLocked(sheet, userId === ctx.userId);
    // Approval was turned off since. The week is no longer the one that was approved, so it can't
    // still say so if approval is turned on again. History keeps the approval.
    await setStatus(
      tx,
      ctx,
      project,
      { userId, week },
      {
        action: 'timesheet.reopened',
        status: 'open',
        reason: 'Its time changed while approval was off.',
        decidedBy: null,
        decidedAt: null,
      },
    );
  }
}

/** Says what to do about it. Claude shows this message too. */
function weekLocked({ status, weekStart }: SheetRow, own: boolean) {
  const next = {
    submitted: own ? 'Withdraw it first.' : 'Return it first, with a reason.',
    approved: own
      ? 'Ask a project manager to reopen it.'
      : 'Reopen it first, with a reason. The person it belongs to can then submit it again.',
  }[status as 'submitted' | 'approved'];
  return conflict(
    'week_locked',
    `The week of ${sayDay(weekStart)} is ${status}, so its time can't change. ${next}`,
    { week: weekStart, status },
  );
}

/** The project, locked against a change of its settings, with approval on. */
async function openProject(tx: Tx, ctx: Ctx, key: string) {
  return findProject(tx, ctx, key, { lock: 'share' });
}
function requireApproval(project: FoundProject) {
  if (project.archivedAt) {
    throw conflict('project_archived', `${project.name} is archived. Restore the project first.`);
  }
  if (!project.timesheetApproval) {
    throw conflict('approval_off', `${project.name} doesn't use timesheet approval.`);
  }
}

export const submitWeek = (ctx: Ctx, key: string, week: string) =>
  withWorkspace(ctx, async (tx) => {
    const project = await openProject(tx, ctx, key);
    requirePermission(ctx, 'time.log_own', project);
    requireApproval(project);
    if (week > (await todayIn(tx))) {
      throw conflict('week_not_started', `The week of ${sayDay(week)} hasn't started yet.`);
    }
    await lockWeek(tx, project.id, ctx.userId, week);
    const sheet = await findSheet(tx, project.id, ctx.userId, week);
    if (isLocked(project, sheet?.status)) {
      throw conflict('not_open', `The week of ${sayDay(week)} is already ${sheet!.status}.`);
    }
    await setStatus(
      tx,
      ctx,
      project,
      { userId: ctx.userId, week },
      {
        action: 'timesheet.submitted',
        status: 'submitted',
        submittedAt: new Date(),
        decidedBy: null,
        decidedAt: null,
        reason: null,
      },
    );
  });

export const withdrawWeek = (ctx: Ctx, key: string, week: string) =>
  withWorkspace(ctx, async (tx) => {
    const project = await openProject(tx, ctx, key);
    requirePermission(ctx, 'time.log_own', project);
    requireApproval(project);
    await lockWeek(tx, project.id, ctx.userId, week);
    const sheet = await findSheet(tx, project.id, ctx.userId, week);
    if (sheet?.status !== 'submitted') {
      throw conflict(
        'not_submitted',
        sheet?.status === 'approved'
          ? `The week of ${sayDay(week)} is already approved. Ask a project manager to reopen it.`
          : `The week of ${sayDay(week)} isn't submitted.`,
      );
    }
    await setStatus(
      tx,
      ctx,
      project,
      { userId: ctx.userId, week },
      { action: 'timesheet.withdrawn', status: 'open', submittedAt: null },
    );
  });

const decisions = {
  approve: { from: 'submitted', to: 'approved', action: 'timesheet.approved' },
  return: { from: 'submitted', to: 'returned', action: 'timesheet.returned' },
  reopen: { from: 'approved', to: 'open', action: 'timesheet.reopened' },
} as const;

/** Nobody decides about their own week. The database refuses it as well. */
export const decideWeek = (
  ctx: Ctx,
  key: string,
  { week, userId }: { week: string; userId: string },
  decision: keyof typeof decisions,
  reason: string | null = null,
) =>
  withWorkspace(ctx, async (tx) => {
    const project = await openProject(tx, ctx, key);
    requirePermission(ctx, 'timesheet.decide', project);
    await lockWeek(tx, project.id, userId, week);
    const sheet = await findSheet(tx, project.id, userId, week);
    if (!sheet) {
      const [member] = await tx
        .select({ id: projectMembers.id })
        .from(projectMembers)
        .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId)));
      if (!member) throw notFound('This timesheet');
    }
    if (userId === ctx.userId) {
      throw new AppError(
        403,
        'own_timesheet',
        'Nobody approves their own week. Ask another project manager or a workspace admin.',
      );
    }
    requireApproval(project);
    const { from, to, action } = decisions[decision];
    if (sheet?.status !== from) {
      throw conflict(
        `not_${from}`,
        `The week of ${sayDay(week)} isn't ${from}. It may have just changed. Look at it again.`,
      );
    }
    await setStatus(
      tx,
      ctx,
      project,
      { userId, week },
      { action, status: to, decidedBy: ctx.userId, decidedAt: new Date(), reason },
    );
  });

/** Timesheets of these weeks, by person and week. The caller must know who may see them. */
export async function sheetsFor(tx: Tx, projectIds: string[], weeks: string[], userId?: string) {
  if (projectIds.length === 0 || weeks.length === 0) return [];
  return tx
    .select({
      sheet: timesheets,
      person: { id: users.id, name: users.name },
      decider: { id: deciders.id, name: deciders.name },
    })
    .from(timesheets)
    .innerJoin(users, eq(users.id, timesheets.userId))
    .leftJoin(deciders, eq(deciders.id, timesheets.decidedBy))
    .where(
      and(
        inArray(timesheets.projectId, projectIds),
        inArray(timesheets.weekStart, weeks),
        userId ? eq(timesheets.userId, userId) : undefined,
      ),
    );
}

/** The person's own weeks that are waiting for an answer or came back, latest first. */
export async function openSheets(tx: Tx, projectId: string, userId: string) {
  const rows = await tx
    .select({
      week: timesheets.weekStart,
      status: timesheets.status,
      minutes: sql<number>`(
        select coalesce(sum(te.minutes), 0)::int
        from time_entries te join issues i on i.id = te.issue_id
        where te.removed_at is null and i.project_id = ${projectId} and te.user_id = ${userId}
          and te.worked_on between ${timesheets.weekStart} and ${timesheets.weekStart} + 6)`,
      reason: timesheets.reason,
      submittedAt: timesheets.submittedAt,
      decidedBy: { id: users.id, name: users.name },
      decidedAt: timesheets.decidedAt,
    })
    .from(timesheets)
    .leftJoin(users, eq(users.id, timesheets.decidedBy))
    .where(
      and(
        eq(timesheets.projectId, projectId),
        eq(timesheets.userId, userId),
        // "open" with someone's decision is a week that was reopened.
        sql`(${timesheets.status} in ('submitted', 'returned')
          or (${timesheets.status} = 'open' and ${timesheets.decidedBy} is not null))`,
      ),
    )
    .orderBy(desc(timesheets.weekStart))
    .limit(10);
  return rows.map(({ submittedAt, decidedAt, ...row }) => ({
    ...row,
    submittedAt: submittedAt?.toISOString() ?? null,
    decidedAt: decidedAt?.toISOString() ?? null,
  }));
}

/** Weeks with something for this person to approve, oldest first. */
export const waitingWeeks = (tx: Tx, projectId: string, notFor: string) =>
  tx
    .select({ week: timesheets.weekStart, count: sql<number>`count(*)::int` })
    .from(timesheets)
    .where(
      and(
        eq(timesheets.projectId, projectId),
        eq(timesheets.status, 'submitted'),
        ne(timesheets.userId, notFor),
      ),
    )
    .groupBy(timesheets.weekStart)
    .orderBy(asc(timesheets.weekStart));

/** The project managers who can approve, and whether a workspace admin can. */
export async function approvers(tx: Tx, project: { id: string }) {
  const rows = await tx
    .select({
      id: users.id,
      name: users.name,
      role: projectMembers.role,
      workspaceRole: memberships.role,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.userId, memberships.userId), eq(projectMembers.projectId, project.id)),
    )
    .where(isNull(memberships.deactivatedAt))
    .orderBy(asc(sql`lower(${users.name})`));
  const may = (row: (typeof rows)[number], workspaceRole: 'member' | 'admin') =>
    can({ workspaceRole }, 'timesheet.decide', { role: row.role, timeSharedFrom: null });
  return rows
    .filter((row) => may(row, row.workspaceRole))
    .map((row) => ({ id: row.id, name: row.name, manager: may(row, 'member') }));
}
