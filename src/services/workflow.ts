import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import type { saveWorkflowBody } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import { issues, projects, statuses, workflowTransitions } from '../db/schema.js';
import { record } from './activity.js';
import type { Ctx } from './context.js';
import {
  applyBoard,
  readColumns,
  readStatuses,
  readStatusesAndRules,
  sayNameTaken,
  type BoardChange,
} from './board-settings.js';
import { conflict, forbidden, invalid } from './errors.js';
import { can, requirePermission } from './permissions.js';
import { findProject, type FoundProject } from './projects.js';

/*
 * One place decides whether an issue may move. The board, the issue page, batches, Claude and, from
 * phase 9, automation rules all change a status through changeStatus, which asks this file first.
 * Nothing else may write status_id, apart from removing a status, here or in the board settings,
 * which moves its issues without asking.
 */

export type StatusHere = { id: string; name: string; category: 'todo' | 'active' | 'done' };

/** What the issue will look like after the change, which is what the workflow judges. */
export type IssueAfter = {
  id: string;
  key: string;
  assigneeId: string | null;
  points: number | null;
  estimateMinutes: number | null;
  dueOn: string | null;
  description: string;
};

export type Field = 'assignee' | 'points' | 'estimate' | 'due' | 'description';

export const fieldNames: Record<Field, string> = {
  assignee: 'an assignee',
  points: 'its points',
  estimate: 'a time estimate',
  due: 'a due date',
  description: 'a description',
};

const whoNames = {
  anyone: 'anyone who can change issues',
  assignee: 'the assignee',
  managers: 'a project manager',
} as const;

type Transition = {
  name: string | null;
  fromStatusId: string | null;
  toStatusId: string;
  who: 'anyone' | 'assignee' | 'managers';
  requiredFields: string[];
  subtasksDone: boolean;
};

/** message is the whole sentence; short is the few words a menu puts under a choice. */
export type Refusal =
  | { why: 'not_allowed'; message: string; short: string; allowed: StatusHere[] }
  | { why: 'not_ready'; message: string; short: string; missing: Field[]; subtasks: string[] }
  | { why: 'not_you'; message: string; short: string; who: Transition['who'] };

/** Every move the project allows. Read once, then asked about each status in turn. */
export async function readWorkflow(tx: Tx, project: FoundProject) {
  if (project.workflow === 'open') return [];
  return tx
    .select({
      name: workflowTransitions.name,
      fromStatusId: workflowTransitions.fromStatusId,
      toStatusId: workflowTransitions.toStatusId,
      who: workflowTransitions.who,
      requiredFields: workflowTransitions.requiredFields,
      subtasksDone: workflowTransitions.subtasksDone,
    })
    .from(workflowTransitions)
    .where(eq(workflowTransitions.projectId, project.id));
}

export type Workflow = Awaited<ReturnType<typeof readWorkflow>>;

/**
 * The move that applies: the exact one if there is one, otherwise the "any status" one. An exact
 * move wins because it says more.
 */
export function moveFor(workflow: Workflow, from: string, to: string): Transition | undefined {
  return (
    workflow.find((move) => move.fromStatusId === from && move.toStatusId === to) ??
    workflow.find((move) => move.fromStatusId === null && move.toStatusId === to)
  );
}

/** Where an issue in this status may go, leaving out the status it is already in. */
export function statusesFrom(workflow: Workflow, from: string, all: StatusHere[]): StatusHere[] {
  return all.filter((status) => status.id !== from && moveFor(workflow, from, status.id));
}

export function listOf(words: string[]) {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** The subtasks of an issue that aren't finished. */
async function unfinishedSubtasks(tx: Tx, project: FoundProject, issueId: string) {
  const rows = await tx
    .select({ number: issues.number })
    .from(issues)
    .innerJoin(statuses, eq(statuses.id, issues.statusId))
    .where(
      and(
        eq(issues.projectId, project.id),
        eq(issues.parentId, issueId),
        isNull(issues.archivedAt),
        ne(statuses.category, 'done'),
      ),
    )
    .orderBy(asc(issues.number));
  return rows.map((row) => `${project.key}-${row.number}`);
}

function missingFields(move: Transition, issue: IssueAfter): Field[] {
  const filled: Record<Field, boolean> = {
    assignee: issue.assigneeId !== null,
    points: issue.points !== null,
    estimate: issue.estimateMinutes !== null,
    due: issue.dueOn !== null,
    description: issue.description.trim() !== '',
  };
  return move.requiredFields.filter((field): field is Field => !filled[field as Field]);
}

/**
 * Whether this person may move this issue to this status, and if not, why. Returns nothing when the
 * move is fine. An open workflow allows everything.
 */
export async function decideMove(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  {
    workflow,
    from,
    to,
    issue,
    all,
    unfinished,
  }: {
    workflow: Workflow;
    from: StatusHere;
    to: StatusHere;
    issue: IssueAfter;
    all: StatusHere[];
    /** The issue's unfinished subtasks, when they have already been read. */
    unfinished?: string[];
  },
): Promise<Refusal | undefined> {
  if (project.workflow === 'open') return undefined;
  const move = moveFor(workflow, from.id, to.id);
  if (!move) {
    const allowed = statusesFrom(workflow, from.id, all);
    const where =
      allowed.length === 0
        ? `From ${from.name} it can't go anywhere.`
        : `From ${from.name} it can go to: ${listOf(allowed.map((status) => status.name))}.`;
    return {
      why: 'not_allowed',
      message: `${issue.key} can't go from ${from.name} to ${to.name}. ${where}`,
      short: 'Not in the workflow',
      allowed,
    };
  }

  // A project manager may always make a move meant for the assignee.
  const manager = can(ctx, 'issue.move_restricted', project);
  const mayMove =
    move.who === 'anyone' ||
    manager ||
    (move.who === 'assignee' && issue.assigneeId === ctx.userId);
  if (!mayMove) {
    return {
      why: 'not_you',
      message: `Only ${whoNames[move.who]} can move ${issue.key} to ${to.name}.`,
      short: move.who === 'managers' ? 'Project managers only' : 'The assignee only',
      who: move.who,
    };
  }

  const missing = missingFields(move, issue);
  const subtasks = move.subtasksDone
    ? (unfinished ?? (await unfinishedSubtasks(tx, project, issue.id)))
    : [];
  if (missing.length > 0 || subtasks.length > 0) {
    const asked = [
      ...(missing.length > 0 ? [`set ${listOf(missing.map((field) => fieldNames[field]))}`] : []),
      ...(subtasks.length > 0
        ? [
            `finish ${subtasks.length} ${subtasks.length === 1 ? 'subtask' : 'subtasks'} (${subtasks.join(', ')})`,
          ]
        : []),
    ];
    const needs = [
      ...(missing.length > 0 ? [listOf(missing.map((field) => fieldNames[field]))] : []),
      ...(subtasks.length > 0
        ? [`${subtasks.length} ${subtasks.length === 1 ? 'subtask' : 'subtasks'} finished`]
        : []),
    ];
    return {
      why: 'not_ready',
      message: `Before ${issue.key} can go to ${to.name}, ${listOf(asked)}.`,
      short: `Needs ${listOf(needs)}`,
      missing,
      subtasks,
    };
  }
  return undefined;
}

/**
 * Every status this issue could be moved to, and why not where it can't. The screens use it to
 * disable a choice, and Claude to say what to do next.
 */
export async function movesFor(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  { from, issue, all }: { from: StatusHere; issue: IssueAfter; all: StatusHere[] },
) {
  const workflow = await readWorkflow(tx, project);
  const unfinished = workflow.some((move) => move.subtasksDone)
    ? await unfinishedSubtasks(tx, project, issue.id)
    : [];
  const moves = [];
  for (const to of all) {
    if (to.id === from.id) continue;
    const refusal = await decideMove(tx, ctx, project, {
      workflow,
      from,
      to,
      issue,
      all,
      unfinished,
    });
    moves.push({
      statusId: to.id,
      name: to.name,
      move: moveFor(workflow, from.id, to.id)?.name ?? null,
      allowed: refusal === undefined,
      reason: refusal?.message ?? null,
      short: refusal?.short ?? null,
      why: refusal?.why ?? null,
    });
  }
  return moves;
}

/** The same decision, as the answer a route or a tool gives. */
export function refuse(refusal: Refusal): never {
  if (refusal.why === 'not_you') {
    throw forbidden('issue.move_restricted');
  }
  if (refusal.why === 'not_allowed') {
    throw conflict('move_not_allowed', refusal.message, {
      allowed: refusal.allowed.map((status) => ({ id: status.id, name: status.name })),
    });
  }
  throw conflict('move_not_ready', refusal.message, {
    missing: refusal.missing,
    subtasks: refusal.subtasks,
  });
}

/**
 * A new issue in a restricted workflow starts in a todo status. Otherwise anything could be created
 * straight into Done, going round every move.
 */
export function requireStart(project: FoundProject, status: StatusHere, all: StatusHere[]) {
  if (project.workflow === 'open' || status.category === 'todo') return;
  const starts = all.filter((other) => other.category === 'todo');
  throw conflict(
    'move_not_allowed',
    `A new issue can't start in ${status.name}. It can start in: ${listOf(starts.map((s) => s.name))}.`,
    { allowed: starts.map((s) => ({ id: s.id, name: s.name })) },
  );
}

/* ---- Reading and saving the workflow, phase 8.2 ---- */

type SaveBody = z.infer<typeof saveWorkflowBody>;

async function describeWorkflow(tx: Tx, project: FoundProject) {
  const all = await readStatusesAndRules(tx, project.id);
  // In board order, "any status" last, so the list reads the way the board does. Rows written in
  // one statement share a time, so ordering by when they were made would be no order at all.
  const from = alias(statuses, 'from_status');
  const to = alias(statuses, 'to_status');
  const moves = await tx
    .select({
      name: workflowTransitions.name,
      fromStatusId: workflowTransitions.fromStatusId,
      toStatusId: workflowTransitions.toStatusId,
      who: workflowTransitions.who,
      requiredFields: workflowTransitions.requiredFields,
      subtasksDone: workflowTransitions.subtasksDone,
    })
    .from(workflowTransitions)
    .leftJoin(from, eq(from.id, workflowTransitions.fromStatusId))
    .innerJoin(to, eq(to.id, workflowTransitions.toStatusId))
    .where(eq(workflowTransitions.projectId, project.id))
    .orderBy(sql`${from.position} nulls last`, asc(to.position));
  return {
    settingsVersion: project.settingsVersion,
    workflow: project.workflow,
    statuses: all,
    moves: moves.map((move) => ({
      ...move,
      requiredFields: move.requiredFields as Field[],
    })),
  };
}

export async function getWorkflow(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    requirePermission(ctx, 'project.settings', project);
    return describeWorkflow(tx, project);
  });
}

type Before = Awaited<ReturnType<typeof describeWorkflow>>;
type SentStatus = NonNullable<SaveBody['statuses']>[number];

/**
 * The statuses this save keeps or makes, checked against the ones that are there. The rest of what
 * could be wrong with them, such as two with one name, is checked by applyBoard.
 */
function checkStatuses(before: Before, sent: SentStatus[]) {
  const known = new Set(before.statuses.map((status) => status.id));
  const seen = new Set<string>();
  for (const status of sent) {
    if (seen.has(status.id)) throw invalid({ statuses: 'A status is listed twice.' });
    seen.add(status.id);
    if (status.isNew && known.has(status.id)) {
      throw invalid({ statuses: `${status.name} is sent as new, but it is already here.` });
    }
    if (!status.isNew && !known.has(status.id)) {
      throw invalid({ statuses: 'A status in this project has gone.' });
    }
  }
}

/** Whether the statuses themselves change, and not only where they are drawn. */
function statusesChange(before: Before, sent: SentStatus[], removed: SaveBody['removed']) {
  if (removed.length > 0 || sent.length !== before.statuses.length) return true;
  return sent.some((status) => {
    const old = before.statuses.find((row) => row.id === status.id);
    return !old || old.name !== status.name || old.category !== status.category;
  });
}

const categories = ['todo', 'active', 'done'] as const;
const mostColumns = 20;

/**
 * Column names once each column in "wanted" has its new one. A name that another column has is not
 * taken: that column keeps the name it had, which can stand in the way of another, so look again.
 */
function renamed(names: string[], wanted: Map<number, string>) {
  const taken = new Map(wanted);
  for (;;) {
    const next = names.map((name, at) => taken.get(at) ?? name);
    const lower = next.map((name) => name.toLowerCase());
    const clash = [...taken.keys()].find((at) =>
      lower.some((name, other) => other !== at && name === lower[at]),
    );
    if (clash === undefined) return next;
    taken.delete(clash);
  }
}

/**
 * The board with the statuses of this save on it. A new status gets a column of its own, named after
 * it: after the last column with a status of its category, or of an earlier one, or first. It joins a
 * column that already has its name, and an existing column when the board is full. A column that
 * holds one status and has its name follows it: it is renamed with it, and goes with it. Any other
 * column was shaped by hand, so it stays as it is. Answers with the statuses in board order as well,
 * because the ids that come back are in that order.
 */
async function boardWith(
  tx: Tx,
  project: FoundProject,
  sent: SentStatus[],
  removed: SaveBody['removed'],
): Promise<{ order: SentStatus[]; change: BoardChange }> {
  const now = await readStatuses(tx, project.id);
  const byId = new Map(sent.map((status) => [status.id, status]));
  const kept = now.flatMap((row) => {
    const status = byId.get(row.id);
    return status ? [{ status, columnId: row.columnId }] : [];
  });
  const newNames = new Set(sent.filter((s) => s.isNew).map((s) => s.name.toLowerCase()));
  const before = (await readColumns(tx, project.id)).map((column) => {
    const [only, ...more] = now.filter((row) => row.columnId === column.id);
    const own = more.length === 0 && only?.name.toLowerCase() === column.name.toLowerCase();
    return { column, own: own ? only : undefined };
  });
  const names = renamed(
    before.map(({ column }) => column.name),
    new Map(
      before.flatMap(({ own }, at) => {
        const status = own && byId.get(own.id);
        return status && status.name !== own.name ? [[at, status.name] as const] : [];
      }),
    ),
  );
  const columns: (Omit<BoardChange['columns'][number], 'statuses'> & { holds: SentStatus[] })[] =
    before.flatMap(({ column, own }, at) => {
      // Its status goes, unless a new one takes the name and so the column.
      if (own && !byId.has(own.id) && !newNames.has(column.name.toLowerCase())) return [];
      return [
        {
          ...column,
          name: names[at]!,
          holds: kept.filter((row) => row.columnId === column.id).map((row) => row.status),
        },
      ];
    });
  const off = kept.filter((row) => row.columnId === null).map((row) => row.status);

  const lastWith = (wanted: readonly SentStatus['category'][]) =>
    columns.findLastIndex((column) =>
      column.holds.some((status) => wanted.includes(status.category)),
    );
  for (const status of sent) {
    if (!status.isNew) continue;
    const named = columns.find((column) => column.name.toLowerCase() === status.name.toLowerCase());
    const same = lastWith([status.category]);
    if (named) {
      named.holds.push(status);
    } else if (columns.length >= mostColumns) {
      // Nothing of its category is on the board when "same" is -1, which is also the last column.
      columns.at(same)!.holds.push(status);
    } else {
      const earlier = categories.slice(0, categories.indexOf(status.category));
      const after = same >= 0 ? same : lastWith(earlier);
      columns.splice(after + 1, 0, {
        id: null,
        name: status.name,
        minCards: null,
        maxCards: null,
        holds: [status],
      });
    }
  }

  const order = [...columns.flatMap((column) => column.holds), ...off];
  const placeOf = (id: string) => order.findIndex((status) => status.id === id);
  return {
    order,
    change: {
      statuses: order.map(({ id, isNew, name, category }) => ({
        id: isNew ? null : id,
        name,
        category,
      })),
      columns: columns.map(({ holds, ...column }) => ({
        ...column,
        statuses: holds.map((status) => placeOf(status.id)),
      })),
      removed: removed.map((gone) => {
        const moveTo = placeOf(gone.moveTo);
        if (moveTo < 0) {
          throw invalid({ removed: 'Choose where the issues of a removed status go.' });
        }
        return { id: gone.id, moveTo };
      }),
    },
  };
}

/** The same moves, whatever order they come in. */
function sameMoves(a: SaveBody['moves'], b: SaveBody['moves']) {
  const asText = (moves: SaveBody['moves']) =>
    moves
      .map((move) =>
        JSON.stringify([
          move.fromStatusId,
          move.toStatusId,
          move.name,
          move.who,
          [...move.requiredFields].sort(),
          move.subtasksDone,
        ]),
      )
      .sort()
      .join('\n');
  return asText(a) === asText(b);
}

/**
 * Replaces the workflow and every move it allows. With "statuses" it also adds, renames and removes
 * statuses and keeps where each is drawn, all in one transaction, so a refused save changes nothing.
 * Issues move only when their status is removed.
 */
export async function saveWorkflow(ctx: Ctx, key: string, body: SaveBody) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key, { lock: true });
    requirePermission(ctx, 'project.settings', project);
    if (project.archivedAt !== null) {
      throw conflict('project_archived', 'Restore the project before changing its workflow.');
    }
    if (body.settingsVersion !== project.settingsVersion) {
      throw conflict(
        'settings_changed',
        'Someone else changed this workflow while you were working. Open it again, then save.',
        { settingsVersion: project.settingsVersion },
      );
    }
    const before = await describeWorkflow(tx, project);
    if (body.statuses) checkStatuses(before, body.statuses);
    const here = new Set((body.statuses ?? before.statuses).map((status) => status.id));
    for (const move of body.moves) {
      const ends = [move.fromStatusId, move.toStatusId].filter((end) => end !== null);
      const lost = ends.find((end) => !here.has(end));
      if (lost === undefined) continue;
      const gone = before.statuses.find((status) => status.id === lost);
      throw invalid({
        moves: gone
          ? `A move still uses ${gone.name}, which isn't kept.`
          : `Choose statuses in ${project.name}`,
      });
    }

    // Moves first, because they point at statuses that may go.
    await tx.delete(workflowTransitions).where(eq(workflowTransitions.projectId, project.id));

    /** The real id of each new status, by the id its sender made up. That one is never stored. */
    const madeIds = new Map<string, string>();
    const realId = (id: string) => madeIds.get(id) ?? id;
    let boardChanged = false;
    let placesChanged = false;
    if (body.statuses) {
      boardChanged = statusesChange(before, body.statuses, body.removed);
      if (boardChanged) {
        const { order, change } = await boardWith(tx, project, body.statuses, body.removed);
        const ids = await applyBoard(tx, ctx, project, change);
        order.forEach((status, place) => {
          if (status.isNew) madeIds.set(status.id, ids[place]!);
        });
      }
      for (const status of body.statuses) {
        const old = before.statuses.find((row) => row.id === status.id);
        if ((old?.x ?? null) === status.x && (old?.y ?? null) === status.y) continue;
        placesChanged = true;
        await tx
          .update(statuses)
          .set({ canvasX: status.x, canvasY: status.y })
          .where(eq(statuses.id, realId(status.id)));
      }
    }

    if (body.moves.length > 0) {
      await tx.insert(workflowTransitions).values(
        body.moves.map((move) => ({
          workspaceId: ctx.workspaceId,
          projectId: project.id,
          name: move.name,
          fromStatusId: move.fromStatusId === null ? null : realId(move.fromStatusId),
          toStatusId: realId(move.toStatusId),
          who: move.who,
          requiredFields: move.requiredFields,
          subtasksDone: move.subtasksDone,
        })),
      );
    }
    const [saved] = await tx
      .update(projects)
      .set({ workflow: body.workflow, settingsVersion: project.settingsVersion + 1 })
      .where(eq(projects.id, project.id))
      .returning();

    const shown = (moves: SaveBody['moves'], all: { id: string; name: string }[]) => {
      const name = (id: string | null) =>
        id === null ? 'Any status' : (all.find((status) => status.id === id)?.name ?? '');
      return moves.map((move) => ({
        name: move.name,
        from: name(move.fromStatusId),
        to: name(move.toStatusId),
        who: move.who,
        requiredFields: move.requiredFields,
        subtasksDone: move.subtasksDone,
      }));
    };
    // Where things are drawn is no news in itself, so history says only that the drawing changed.
    const arranged =
      placesChanged &&
      !boardChanged &&
      before.workflow === body.workflow &&
      sameMoves(before.moves, body.moves);
    await record(tx, ctx, {
      projectId: project.id,
      action: 'workflow.changed',
      field: 'workflow',
      oldValue: { workflow: before.workflow, moves: shown(before.moves, before.statuses) },
      newValue: {
        workflow: body.workflow,
        moves: shown(body.moves, body.statuses ?? before.statuses),
        ...(arranged && { arranged: true }),
      },
    });
    return describeWorkflow(tx, { ...project, ...saved! });
  }).catch(sayNameTaken);
}

/**
 * The workflow in words, for Claude and for anyone who may see the project. Reading how work moves
 * needs no more than project.view: everyone has to know where their issues can go.
 */
export async function getWorkflowShape(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    if (project.workflow === 'open') return null;
    const { statuses: all, moves } = await describeWorkflow(tx, project);
    const name = (id: string | null) =>
      id === null ? 'Any status' : (all.find((status) => status.id === id)?.name ?? '');
    return moves.map((move) => ({
      name: move.name,
      from: name(move.fromStatusId),
      to: name(move.toStatusId),
      who: move.who,
      must_be_filled_in: move.requiredFields,
      subtasks_done: move.subtasksDone,
    }));
  });
}
