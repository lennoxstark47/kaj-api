import { and, asc, eq, inArray, notInArray, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { saveBoardSettingsBody } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import {
  activity,
  boardColumns,
  issues,
  projects,
  statuses,
  workflowTransitions,
} from '../db/schema.js';
import { record } from './activity.js';
import { pauseRulesUsing, rulesThatAreOn, statusesIn } from './automation/pausing.js';
import type { Ctx } from './context.js';
import { brokenUniqueRule, conflict, invalid } from './errors.js';
import { requirePermission } from './permissions.js';
import { findProject, type FoundProject } from './projects.js';
import { saveToday } from './sprint-days.js';

/*
 * The shape of one project's board: its statuses, the columns that show them, and their card
 * limits. Saved in one go, so the board is never half changed. The workflow page can add, rename and
 * remove statuses too, and uses applyBoard below for it, so there is one way to change them.
 */

type Body = z.infer<typeof saveBoardSettingsBody>;
type StatusRow = typeof statuses.$inferSelect;
/** The board as it should become. The caller has already looked at the version. */
export type BoardChange = Omit<Body, 'settingsVersion'>;

/**
 * Archived issues are counted too, because they move with the status. Counted by joining, not by a
 * subquery: in a query over one table Drizzle writes a column as a bare name, which a subquery over
 * another table would read as its own.
 */
export async function readStatuses(tx: Tx, projectId: string) {
  return tx
    .select({
      id: statuses.id,
      name: statuses.name,
      category: statuses.category,
      columnId: statuses.columnId,
      x: statuses.canvasX,
      y: statuses.canvasY,
      issues: sql<number>`count(${issues.id})::int`,
    })
    .from(statuses)
    .leftJoin(issues, eq(issues.statusId, statuses.id))
    .where(eq(statuses.projectId, projectId))
    .groupBy(statuses.id, statuses.position)
    .orderBy(asc(statuses.position), asc(statuses.id));
}

export async function readColumns(tx: Tx, projectId: string) {
  return tx
    .select({
      id: boardColumns.id,
      name: boardColumns.name,
      minCards: boardColumns.minCards,
      maxCards: boardColumns.maxCards,
    })
    .from(boardColumns)
    .where(eq(boardColumns.projectId, projectId))
    .orderBy(asc(boardColumns.position), asc(boardColumns.id));
}

/** The same, with the rules that would pause if the status was removed. */
export async function readStatusesAndRules(tx: Tx, projectId: string) {
  const rules = await rulesThatAreOn(tx, [projectId]);
  return (await readStatuses(tx, projectId)).map((status) => ({
    ...status,
    rules: rules.filter((rule) => statusesIn(rule).includes(status.id)).map((rule) => rule.name),
  }));
}

async function describe(tx: Tx, project: FoundProject) {
  return {
    settingsVersion: project.settingsVersion,
    statuses: await readStatusesAndRules(tx, project.id),
    columns: await readColumns(tx, project.id),
  };
}

/**
 * The board's shape for anyone who can open the project: its columns, the statuses each one shows,
 * and its card limits. Claude reads this; changing it needs project.settings and the route below.
 */
export async function getBoardShape(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    const columns = await readColumns(tx, project.id);
    const all = await readStatuses(tx, project.id);
    return columns.map((column) => ({
      column: column.name,
      statuses: all.filter((status) => status.columnId === column.id).map((status) => status.name),
      smallest: column.minCards,
      largest: column.maxCards,
    }));
  });
}

export async function getBoardSettings(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    requirePermission(ctx, 'project.settings', project);
    return describe(tx, project);
  });
}

/** What the save would do, once it is known to make sense. */
type Plan = {
  keep: { id: string | null; name: string; category: 'todo' | 'active' | 'done' }[];
  columns: Body['columns'];
  /** Where each place in "keep" sits: the column's place, or nothing when it is off the board. */
  columnOf: (number | undefined)[];
  removed: { status: StatusRow; moveTo: number }[];
};

/** Everything that would make the board impossible, said in the words of the form. */
function check(body: BoardChange, before: StatusRow[]): Plan {
  const byId = new Map(before.map((status) => [status.id, status]));
  const seen = new Set<string>();
  for (const status of body.statuses) {
    if (status.id === null) continue;
    if (!byId.has(status.id)) throw invalid({ statuses: 'A status in this project has gone.' });
    if (seen.has(status.id)) throw invalid({ statuses: 'A status is listed twice.' });
    seen.add(status.id);
  }
  const names = new Set<string>();
  for (const status of body.statuses) {
    const name = status.name.toLowerCase();
    if (names.has(name)) {
      throw invalid({ statuses: `Two statuses are called "${status.name}". Use one name once.` });
    }
    names.add(name);
  }
  const columnNames = new Set<string>();
  for (const column of body.columns) {
    const name = column.name.toLowerCase();
    if (columnNames.has(name)) {
      throw invalid({ columns: `Two columns are called "${column.name}". Use one name once.` });
    }
    columnNames.add(name);
    if (column.minCards !== null && column.maxCards !== null && column.minCards > column.maxCards) {
      throw invalid({
        columns: `${column.name} can't hold at least ${column.minCards} and at most ${column.maxCards}.`,
      });
    }
  }
  const columnOf: (number | undefined)[] = body.statuses.map(() => undefined);
  body.columns.forEach((column, place) => {
    for (const at of column.statuses) {
      if (at >= body.statuses.length)
        throw invalid({ columns: 'A column holds a status that isn’t listed.' });
      if (columnOf[at] !== undefined) {
        throw invalid({ columns: `${body.statuses[at]!.name} is in two columns. Put it in one.` });
      }
      columnOf[at] = place;
    }
  });

  const removedIds = new Set<string>();
  const removed = body.removed.map((gone) => {
    const status = byId.get(gone.id);
    if (!status) throw invalid({ removed: 'A status you removed has already gone.' });
    if (seen.has(gone.id)) throw invalid({ removed: 'A status is both kept and removed.' });
    if (removedIds.has(gone.id)) throw invalid({ removed: 'A status is removed twice.' });
    removedIds.add(gone.id);
    if (gone.moveTo >= body.statuses.length) {
      throw invalid({ removed: 'Choose where the issues of a removed status go.' });
    }
    return { status, moveTo: gone.moveTo };
  });
  const missing = before.filter((status) => !seen.has(status.id) && !removedIds.has(status.id));
  if (missing.length > 0) {
    throw invalid({
      statuses: `${missing[0]!.name} is neither kept nor removed. Send every status.`,
    });
  }
  return { keep: body.statuses, columns: body.columns, columnOf, removed };
}

/** Keeps the sprint, unless it is completed: an open issue there would show in no list of work. */
const openSprint = sql`case when exists (select 1 from sprints s
  where s.id = ${issues.sprintId} and s.state = 'completed') then null else ${issues.sprintId} end`;

/** The issues of a removed status move, keeping their place and their history. */
async function moveIssues(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  from: StatusRow,
  to: { id: string; name: string; category: string },
) {
  const moving = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.projectId, project.id), eq(issues.statusId, from.id)));
  if (moving.length === 0) return 0;
  const ids = moving.map((issue) => issue.id);
  await tx
    .update(issues)
    .set({
      statusId: to.id,
      completedAt: to.category === 'done' ? sql`coalesce(${issues.completedAt}, now())` : sql`null`,
      version: sql`${issues.version} + 1`,
      updatedAt: new Date(),
      // An issue that is open again doesn't belong in a completed sprint.
      sprintId: to.category === 'done' ? sql`${issues.sprintId}` : openSprint,
    })
    .where(inArray(issues.id, ids));
  // One row for each issue, under the manager's name, in the same request.
  await tx.insert(activity).values(
    ids.map((issueId) => ({
      workspaceId: ctx.workspaceId,
      projectId: project.id,
      issueId,
      actorId: ctx.userId,
      accessTokenId: ctx.accessTokenId,
      requestId: ctx.requestId,
      action: 'issue.updated',
      field: 'status',
      oldValue: { id: from.id, name: from.name, category: from.category },
      newValue: { id: to.id, name: to.name, category: to.category },
    })),
  );
  return ids.length;
}

/** A status that changes category changes what its issues count as. */
async function applyCategory(
  tx: Tx,
  project: FoundProject,
  statusId: string,
  category: 'todo' | 'active' | 'done',
) {
  const here = and(eq(issues.projectId, project.id), eq(issues.statusId, statusId));
  if (category === 'done') {
    await tx
      .update(issues)
      .set({ completedAt: sql`coalesce(${issues.completedAt}, now())` })
      .where(here);
    return;
  }
  await tx.update(issues).set({ completedAt: null, sprintId: openSprint }).where(here);
}

/**
 * Makes the board what the change says, and answers with the id of each status in the order given.
 * The caller locks the project, checks who is asking and which version they saw, and raises the
 * version, so one save raises it once whatever else it changes.
 */
export async function applyBoard(tx: Tx, ctx: Ctx, project: FoundProject, body: BoardChange) {
  const before = await tx
    .select()
    .from(statuses)
    .where(eq(statuses.projectId, project.id))
    .orderBy(asc(statuses.position), asc(statuses.id));
  const beforeColumns = await readColumns(tx, project.id);
  const plan = check(body, before);
  const was = {
    statuses: before.map(({ name, category }) => ({ name, category })),
    columns: beforeColumns.map(({ name, minCards, maxCards }) => ({ name, minCards, maxCards })),
  };

  // Columns first, because a status points at one.
  const columnIds: string[] = [];
  for (const [place, column] of plan.columns.entries()) {
    const values = {
      name: column.name,
      position: place,
      minCards: column.minCards,
      maxCards: column.maxCards,
    };
    if (column.id && beforeColumns.some((old) => old.id === column.id)) {
      await tx.update(boardColumns).set(values).where(eq(boardColumns.id, column.id));
      columnIds.push(column.id);
    } else {
      const [made] = await tx
        .insert(boardColumns)
        .values({ workspaceId: ctx.workspaceId, projectId: project.id, ...values })
        .returning({ id: boardColumns.id });
      columnIds.push(made!.id);
    }
  }

  // Names are unique whatever their capitals, so two statuses can't swap names in one step. One that
  // is being removed gives its name up too, because a new status may take it.
  await tx
    .update(statuses)
    .set({ name: sql`'~' || ${statuses.id}::text` })
    .where(eq(statuses.projectId, project.id));
  const statusIds: string[] = [];
  const categoryChanged: { id: string; category: 'todo' | 'active' | 'done' }[] = [];
  for (const [place, status] of plan.keep.entries()) {
    const column = plan.columnOf[place];
    const values = {
      name: status.name,
      category: status.category,
      position: place,
      columnId: column === undefined ? null : columnIds[column]!,
    };
    if (status.id) {
      await tx.update(statuses).set(values).where(eq(statuses.id, status.id));
      statusIds.push(status.id);
      const old = before.find((row) => row.id === status.id)!;
      if (old.category !== status.category) {
        categoryChanged.push({ id: status.id, category: status.category });
      }
    } else {
      const [made] = await tx
        .insert(statuses)
        .values({ workspaceId: ctx.workspaceId, projectId: project.id, ...values })
        .returning({ id: statuses.id });
      statusIds.push(made!.id);
    }
  }

  // Removed statuses hand their issues over, then go.
  let moved = 0;
  for (const gone of plan.removed) {
    const target = plan.keep[gone.moveTo]!;
    moved += await moveIssues(tx, ctx, project, gone.status, {
      id: statusIds[gone.moveTo]!,
      name: target.name,
      category: target.category,
    });
  }
  if (plan.removed.length > 0) {
    const gone = plan.removed.map((row) => row.status.id);
    // A move can't point at a status that has left, so the workflow loses those moves.
    await tx
      .delete(workflowTransitions)
      .where(
        and(
          eq(workflowTransitions.projectId, project.id),
          or(
            inArray(workflowTransitions.toStatusId, gone),
            inArray(workflowTransitions.fromStatusId, gone),
          ),
        ),
      );
    await pauseRulesUsing(tx, ctx, project.id, gone);
    await tx.delete(statuses).where(inArray(statuses.id, gone));
  }
  for (const changed of categoryChanged) {
    await applyCategory(tx, project, changed.id, changed.category);
  }
  // A column nobody kept goes. It never changes an issue.
  await tx
    .delete(boardColumns)
    .where(
      columnIds.length > 0
        ? and(eq(boardColumns.projectId, project.id), notInArray(boardColumns.id, columnIds))
        : eq(boardColumns.projectId, project.id),
    );

  const now = {
    statuses: plan.keep.map(({ name, category }) => ({ name, category })),
    columns: plan.columns.map(({ name, minCards, maxCards }) => ({ name, minCards, maxCards })),
  };
  await record(tx, ctx, {
    projectId: project.id,
    action: 'board.changed',
    field: 'board',
    oldValue: was,
    newValue: { ...now, issuesMoved: moved },
  });
  // Points finished can change when a category does, or when issues move to another status.
  if (moved > 0 || categoryChanged.length > 0) await saveToday(tx, project.id);
  return statusIds;
}

/** Two names the check lets through can still be one name to the database. */
export function sayNameTaken(error: unknown): never {
  if (brokenUniqueRule(error) === 'statuses_project_name') {
    throw invalid({ statuses: 'Two statuses would have the same name. Use one name once.' });
  }
  throw error;
}

export async function saveBoardSettings(ctx: Ctx, key: string, body: Body) {
  return withWorkspace(ctx, async (tx) => {
    // The lock is what stops a card landing in a status while it is being removed.
    const project = await findProject(tx, ctx, key, { lock: true });
    requirePermission(ctx, 'project.settings', project);
    if (project.archivedAt !== null) {
      throw conflict('project_archived', 'Restore the project before changing its board.');
    }
    if (body.settingsVersion !== project.settingsVersion) {
      throw conflict(
        'settings_changed',
        'Someone else changed this board while you were working. Open it again, then save.',
        { settingsVersion: project.settingsVersion },
      );
    }
    await applyBoard(tx, ctx, project, body);
    const [saved] = await tx
      .update(projects)
      .set({ settingsVersion: project.settingsVersion + 1 })
      .where(eq(projects.id, project.id))
      .returning();
    return describe(tx, { ...project, ...saved! });
  }).catch(sayNameTaken);
}
