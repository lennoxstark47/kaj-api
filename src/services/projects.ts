import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { createProjectBody, updateProjectBody } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import {
  activity,
  boardColumns,
  issues,
  labels,
  projectMembers,
  projects,
  sprints,
  statuses,
  users,
} from '../db/schema.js';
import { record } from './activity.js';
import type { Ctx } from './context.js';
import { brokenUniqueRule, conflict, notFound } from './errors.js';
import { findPerson, findProjectKey } from './names.js';
import { can, permissionsInProject, requirePermission } from './permissions.js';
import { summarise } from './sprint-views.js';

const defaultStatuses = [
  { name: 'To do', category: 'todo' },
  { name: 'In progress', category: 'active' },
  { name: 'In review', category: 'active' },
  { name: 'Done', category: 'done' },
] as const;

/**
 * The project with your role in it, or "not found" if you can't know it exists.
 * Every service that works inside a project starts here. Lock it before changing its members. A
 * shared lock only keeps its settings as they are.
 */
export async function findProject(
  tx: Tx,
  ctx: Ctx,
  key: string,
  { lock = false, what = 'This project' }: { lock?: boolean | 'share'; what?: string } = {},
) {
  const query = tx.select().from(projects).where(eq(projects.key, key.toUpperCase()));
  const [project] = await (lock ? query.for(lock === 'share' ? 'share' : 'update') : query);
  if (!project) throw notFound(what);
  const [membership] = await tx
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, ctx.userId)));
  const found = { ...project, role: membership?.role ?? null };
  if (!can(ctx, 'project.view', found)) throw notFound(what);
  return found;
}

export type FoundProject = Awaited<ReturnType<typeof findProject>>;

async function describe(tx: Tx, ctx: Ctx, project: FoundProject) {
  const [lead] = await tx
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.id, project.leadId));
  const list = await tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(eq(statuses.projectId, project.id))
    .orderBy(asc(statuses.position));
  const epics = await tx
    .select({ number: issues.number, title: issues.title })
    .from(issues)
    .where(
      and(eq(issues.projectId, project.id), eq(issues.type, 'epic'), isNull(issues.archivedAt)),
    )
    .orderBy(asc(sql`lower(${issues.title})`), asc(issues.number));
  const labelNames = await tx
    .select({ name: labels.name })
    .from(labels)
    .where(eq(labels.projectId, project.id))
    .orderBy(asc(sql`lower(${labels.name})`));
  return {
    id: project.id,
    key: project.key,
    name: project.name,
    lead: lead!,
    archived: project.archivedAt !== null,
    createdAt: project.createdAt.toISOString(),
    role: project.role,
    permissions: permissionsInProject(ctx, project),
    statuses: list,
    epics: epics.map(({ number, title }) => ({ key: `${project.key}-${number}`, title })),
    labels: labelNames.map((label) => label.name),
    time: {
      sharedFrom: project.timeSharedFrom?.toISOString() ?? null,
      approval: project.timesheetApproval,
    },
    ticketCheck: project.ticketCheck,
    timeNotice: await timeNotice(tx, ctx, project),
  };
}

type TimeSetting = 'timeShared' | 'timesheetApproval';

/** The latest change to who sees time or how it is approved, for members other than who made it. */
async function timeNotice(tx: Tx, ctx: Ctx, project: FoundProject) {
  const rows = await tx
    .select({
      id: activity.requestId,
      at: activity.createdAt,
      byId: activity.actorId,
      by: users.name,
      field: activity.field,
    })
    .from(activity)
    .innerJoin(users, eq(users.id, activity.actorId))
    .innerJoin(
      projectMembers,
      and(eq(projectMembers.projectId, activity.projectId), eq(projectMembers.userId, ctx.userId)),
    )
    .where(
      and(
        eq(activity.projectId, project.id),
        eq(activity.action, 'project.time_settings'),
        sql`${activity.createdAt} > greatest(now() - interval '30 days', ${projectMembers.createdAt})`,
      ),
    )
    .orderBy(desc(activity.createdAt))
    .limit(2);
  const [last] = rows;
  if (!last || last.byId === ctx.userId) return null;
  return {
    id: last.id,
    at: last.at.toISOString(),
    by: last.by,
    changed: rows.filter((row) => row.id === last.id).map((row) => row.field as TimeSetting),
  };
}

export async function listProjects(ctx: Ctx, options: { archived: boolean }) {
  requirePermission(ctx, 'workspace.view');
  const { rows, active, all } = await withWorkspace(ctx, async (tx) => {
    const rows = await tx
      .select({
        id: projects.id,
        key: projects.key,
        name: projects.name,
        lead: { id: users.id, name: users.name },
        archivedAt: projects.archivedAt,
        role: projectMembers.role,
        timeSharedFrom: projects.timeSharedFrom,
        createdAt: projects.createdAt,
        openIssues: sql<number>`(
          select count(*)::int from issues i join statuses s on s.id = i.status_id
          where i.project_id = ${projects.id} and i.archived_at is null
            and i.type not in ('epic', 'subtask') and s.category <> 'done')`,
        myOpenIssues: sql<number>`(
          select count(*)::int from issues i join statuses s on s.id = i.status_id
          where i.project_id = ${projects.id} and i.archived_at is null
            and i.assignee_id = ${ctx.userId}
            and i.type not in ('epic', 'subtask') and s.category <> 'done')`,
        lastChange: sql<{
          at: string;
          action: string;
          by: string;
          throughClaude: boolean;
        }>`(
          select json_build_object('at', a.created_at, 'action', a.action, 'by', u.name,
            'throughClaude', a.access_token_id is not null)
          from activity a join users u on u.id = a.actor_id
          where a.workspace_id = ${projects.workspaceId} and a.project_id = ${projects.id}
            -- Not everyone may know about time, pull requests or rules.
            and split_part(a.action, '.', 1) not in ('time', 'timesheet', 'development', 'rule')
          order by a.created_at desc limit 1)`,
      })
      .from(projects)
      .innerJoin(users, eq(users.id, projects.leadId))
      .leftJoin(
        projectMembers,
        and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, ctx.userId)),
      )
      .where(
        and(
          options.archived ? isNotNull(projects.archivedAt) : isNull(projects.archivedAt),
          can(ctx, 'project.view_all') ? undefined : isNotNull(projectMembers.id),
        ),
      )
      .orderBy(asc(sql`lower(${projects.name})`), asc(projects.key));
    const ids = rows.map((row) => row.id);
    const active =
      ids.length > 0
        ? await summarise(tx, and(inArray(sprints.projectId, ids), eq(sprints.state, 'active')))
        : [];
    const all = await tx
      .select({
        projectId: statuses.projectId,
        id: statuses.id,
        name: statuses.name,
        category: statuses.category,
      })
      .from(statuses)
      .where(inArray(statuses.projectId, ids))
      .orderBy(asc(statuses.position));
    return { rows, active, all };
  });
  return rows.map(({ archivedAt, createdAt, lastChange, role, timeSharedFrom, ...row }) => ({
    ...row,
    statuses: all
      .filter((status) => status.projectId === row.id)
      .map(({ id, name, category }) => ({ id, name, category })),
    sprint: active.find((sprint) => sprint.projectId === row.id) ?? null,
    permissions: permissionsInProject(ctx, { role, timeSharedFrom }),
    archived: archivedAt !== null,
    createdAt: createdAt.toISOString(),
    lastChange: { ...lastChange, at: new Date(lastChange.at).toISOString() },
  }));
}

/** A project's key from its key or name. */
export const resolveProjectKey = (ctx: Ctx, text: string) =>
  withWorkspace(ctx, async (tx) => {
    const key = await findProjectKey(tx, ctx, text);
    return (await findProject(tx, ctx, key)).key;
  });

export async function getProject(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => describe(tx, ctx, await findProject(tx, ctx, key)));
}

export const keyTaken = (key: string) =>
  conflict('key_taken', `The key ${key} is already used in this workspace. Choose another.`, {
    fields: { key: `${key} is already used in this workspace` },
  });

/** Says that a key is taken, when that is why a project couldn't be saved. */
export function sayKeyTaken(error: unknown, key: string): never {
  if (brokenUniqueRule(error) === 'projects_workspace_key') throw keyTaken(key);
  throw error;
}

/** You become a manager of it, and so does the lead if that is someone else. */
export const createProject = (
  ctx: Ctx,
  input: z.infer<typeof createProjectBody>,
  leadName?: string,
) =>
  withWorkspace(ctx, async (tx) =>
    describe(tx, ctx, await createProjectIn(tx, ctx, input, leadName)),
  ).catch((error: unknown) => sayKeyTaken(error, input.key));

/** The same as part of something larger. Nobody else can see it before the transaction ends. */
export async function createProjectIn(
  tx: Tx,
  ctx: Ctx,
  input: z.infer<typeof createProjectBody>,
  leadName?: string,
): Promise<FoundProject> {
  requirePermission(ctx, 'project.create');
  const { workspaceId, userId } = ctx;
  const leadId = leadName ? (await findPerson(tx, ctx, 'lead', leadName)).id : userId;
  const [project] = await tx
    .insert(projects)
    .values({ workspaceId, leadId, name: input.name, key: input.key })
    .returning();
  const projectId = project!.id;
  const managers = [...new Set([userId, leadId])];
  await tx
    .insert(projectMembers)
    .values(
      managers.map((id) => ({ workspaceId, projectId, userId: id, role: 'manager' as const })),
    );
  // One column for each status to begin with, so the board looks like Kaj always has.
  const columns = await tx
    .insert(boardColumns)
    .values(
      defaultStatuses.map((status, position) => ({
        workspaceId,
        projectId,
        name: status.name,
        position,
      })),
    )
    .returning({ id: boardColumns.id, position: boardColumns.position });
  const columnAt = new Map(columns.map((column) => [column.position, column.id]));
  await tx.insert(statuses).values(
    defaultStatuses.map((status, position) => ({
      workspaceId,
      projectId,
      position,
      columnId: columnAt.get(position)!,
      ...status,
    })),
  );
  await record(tx, ctx, {
    projectId,
    action: 'project.created',
    newValue: { name: input.name, key: input.key },
  });
  if (leadId !== userId) {
    await record(tx, ctx, {
      projectId,
      action: 'member.added',
      newValue: { userId: leadId, role: 'manager' },
    });
  }
  return { ...project!, role: 'manager' };
}

export async function updateProject(
  ctx: Ctx,
  key: string,
  changes: z.infer<typeof updateProjectBody>,
) {
  return withWorkspace(ctx, async (tx) => {
    const before = await findProject(tx, ctx, key, { lock: true });
    const wasArchived = before.archivedAt !== null;
    const name = changes.name ?? before.name;
    const archived = changes.archived ?? wasArchived;
    if (changes.name !== undefined) requirePermission(ctx, 'project.settings', before);
    if (changes.archived !== undefined) requirePermission(ctx, 'project.archive', before);

    const settings = {
      timeShared: before.timeSharedFrom !== null,
      timesheetApproval: before.timesheetApproval,
    };
    const wanted = {
      timeShared: changes.timeShared ?? settings.timeShared,
      timesheetApproval: changes.timesheetApproval ?? settings.timesheetApproval,
    };
    if (changes.timeShared !== undefined || changes.timesheetApproval !== undefined) {
      requirePermission(ctx, 'project.settings', before);
    }
    if (changes.ticketCheck !== undefined) requirePermission(ctx, 'project.settings', before);
    const ticketCheck = changes.ticketCheck ?? before.ticketCheck;

    const archivedAt = archived ? (before.archivedAt ?? new Date()) : null;
    // Turning sharing on starts from this moment, and turning it off forgets when it began. Rounded
    // up, because JavaScript would otherwise read a moment just before it.
    const sharedFrom = !wanted.timeShared
      ? null
      : settings.timeShared
        ? before.timeSharedFrom
        : sql`date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond'`;
    const [after] = await tx
      .update(projects)
      .set({
        name,
        archivedAt,
        timeSharedFrom: sharedFrom,
        timesheetApproval: wanted.timesheetApproval,
        ticketCheck,
      })
      .where(eq(projects.id, before.id))
      .returning();
    for (const field of ['timeShared', 'timesheetApproval'] as const) {
      if (wanted[field] === settings[field]) continue;
      await record(tx, ctx, {
        projectId: before.id,
        action: 'project.time_settings',
        field,
        oldValue: settings[field],
        newValue: wanted[field],
      });
    }
    if (ticketCheck !== before.ticketCheck) {
      await record(tx, ctx, {
        projectId: before.id,
        action: 'project.ticket_check',
        field: 'ticketCheck',
        oldValue: before.ticketCheck,
        newValue: ticketCheck,
      });
    }
    if (name !== before.name) {
      await record(tx, ctx, {
        projectId: before.id,
        action: 'project.renamed',
        field: 'name',
        oldValue: before.name,
        newValue: name,
      });
    }
    if (archived !== wasArchived) {
      await record(tx, ctx, {
        projectId: before.id,
        action: archived ? 'project.archived' : 'project.restored',
      });
    }
    return describe(tx, ctx, { ...after!, role: before.role });
  });
}
