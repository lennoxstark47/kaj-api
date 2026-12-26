import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import type { saveWorkflowBody } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import { issues, projects, statuses, workflowTransitions } from '../db/schema.js';
import { record } from './activity.js';
import type { Ctx } from './context.js';
import { conflict, forbidden, invalid } from './errors.js';
import { can, requirePermission } from './permissions.js';
import { findProject, type FoundProject } from './projects.js';

/*
 * One place decides whether an issue may move. The board, the issue page, batches, Claude and, from
 * phase 9, automation rules all change a status through changeStatus, which asks this file first.
 * Nothing else may write status_id, apart from removing a status in the board settings, which moves
 * its issues without asking.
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
  const all = await tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(eq(statuses.projectId, project.id))
    .orderBy(asc(statuses.position));
  // In board order, "any status" last, so the list reads the way the board does. Rows written in
  // one statement share a time, so ordering by when they were made would be no order at all.
  const from = alias(statuses, 'from_status');
  const to = alias(statuses, 'to_status');
  const moves = await tx
    .select({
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

/** Replaces the workflow and every move it allows. Issues never move because of a save. */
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
    const here = new Set(before.statuses.map((status) => status.id));
    for (const move of body.moves) {
      const ends = [move.fromStatusId, move.toStatusId].filter((end) => end !== null);
      if (ends.some((end) => !here.has(end))) {
        throw invalid({ moves: `Choose statuses in ${project.name}` });
      }
    }

    await tx.delete(workflowTransitions).where(eq(workflowTransitions.projectId, project.id));
    if (body.moves.length > 0) {
      await tx.insert(workflowTransitions).values(
        body.moves.map((move) => ({
          workspaceId: ctx.workspaceId,
          projectId: project.id,
          fromStatusId: move.fromStatusId,
          toStatusId: move.toStatusId,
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

    const name = (id: string | null) =>
      id === null ? 'Any status' : (before.statuses.find((status) => status.id === id)?.name ?? '');
    const shown = (moves: SaveBody['moves']) =>
      moves.map((move) => ({
        from: name(move.fromStatusId),
        to: name(move.toStatusId),
        who: move.who,
        requiredFields: move.requiredFields,
        subtasksDone: move.subtasksDone,
      }));
    await record(tx, ctx, {
      projectId: project.id,
      action: 'workflow.changed',
      field: 'workflow',
      oldValue: { workflow: before.workflow, moves: shown(before.moves) },
      newValue: { workflow: body.workflow, moves: shown(body.moves) },
    });
    return describeWorkflow(tx, { ...project, ...saved! });
  });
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
      from: name(move.fromStatusId),
      to: name(move.toStatusId),
      who: move.who,
      must_be_filled_in: move.requiredFields,
      subtasks_done: move.subtasksDone,
    }));
  });
}
