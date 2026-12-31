import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { generateKeyBetween } from 'fractional-indexing';
import type { z } from 'zod';
import type {
  createIssueBody,
  IssueType,
  moveIssueBody,
  updateIssueBody,
} from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import {
  issueLabels,
  issues,
  labels,
  memberships,
  projectMembers,
  projects,
  sprints,
  statuses,
  users,
} from '../db/schema.js';
import { record } from './activity.js';
import type { Ctx } from './context.js';
import { conflict, invalid } from './errors.js';
import { attachTo } from './files/attachments.js';
import { describeIssue, findIssue, readKey, type IssueRow } from './issue-views.js';
import { requirePermission } from './permissions.js';
import { findProject, type FoundProject } from './projects.js';
import {
  decideMove,
  readWorkflow,
  refuse,
  requireStart,
  type IssueAfter,
  type StatusHere,
} from './workflow.js';
import { saveToday } from './sprint-days.js';

/*
 * Every change to an issue locks its project first. That keeps numbers, order and nesting right when
 * two people work at once, and a project's team is small enough that nobody waits.
 */

type ParentRow = Pick<IssueRow, 'id' | 'number' | 'type' | 'title' | 'archivedAt'>;

function requireOpenProject(project: FoundProject) {
  if (project.archivedAt) {
    throw conflict('project_archived', `${project.name} is archived. Restore the project first.`);
  }
}

export async function openForChange(tx: Tx, ctx: Ctx, key: string) {
  const { project, issue } = await findIssue(tx, ctx, key, { lock: true });
  requirePermission(ctx, 'issue.write', project);
  requireOpenProject(project);
  return { project, issue, key: `${project.key}-${issue.number}` };
}

/** Refuses a change based on an old version, and sends the current issue so it can be reviewed. */
export async function requireCurrent(
  tx: Tx,
  ctx: Ctx,
  { project, issue, key }: Awaited<ReturnType<typeof openForChange>>,
  version: number | undefined,
) {
  if (issue.archivedAt) {
    throw conflict('issue_archived', `${key} is archived. Restore it before changing it.`);
  }
  if (version !== undefined && version !== issue.version) {
    throw conflict(
      'version_conflict',
      `${key} changed while you were editing. Review the new version, then save again.`,
      { issue: await describeIssue(tx, ctx, project, issue.id) },
    );
  }
}

async function findStatus(tx: Tx, project: FoundProject, id: string) {
  const [status] = await tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(and(eq(statuses.projectId, project.id), eq(statuses.id, id)));
  if (!status) throw invalid({ statusId: `Choose a status in ${project.name}` });
  return status;
}

async function allStatuses(tx: Tx, project: FoundProject): Promise<StatusHere[]> {
  return tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(eq(statuses.projectId, project.id))
    .orderBy(asc(statuses.position));
}

async function firstStatus(tx: Tx, project: FoundProject) {
  const list = await allStatuses(tx, project);
  return list.find((status) => status.category === 'todo') ?? list[0]!;
}

/**
 * The issue as it will be once this change is saved. The workflow judges that, not what is in the
 * database now, so setting the points and the status in one step works.
 */
function afterOf(project: FoundProject, issue: IssueRow, input: Partial<IssueChanges>): IssueAfter {
  const pick = <T>(value: T | null | undefined, current: T | null) =>
    value === undefined ? current : value;
  return {
    id: issue.id,
    key: `${project.key}-${issue.number}`,
    assigneeId: pick(input.assigneeId, issue.assigneeId),
    points: pick(input.points, issue.points),
    estimateMinutes: pick(input.estimateMinutes, issue.estimateMinutes),
    dueOn: pick(input.dueOn, issue.dueOn),
    description: input.description ?? issue.description,
  };
}

async function findAssignee(tx: Tx, project: FoundProject, id: string) {
  const [person] = await tx
    .select({ id: users.id, name: users.name })
    .from(projectMembers)
    .innerJoin(
      memberships,
      and(eq(memberships.userId, projectMembers.userId), isNull(memberships.deactivatedAt)),
    )
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, id)));
  if (!person) throw invalid({ assigneeId: `Choose someone in ${project.name}` });
  return person;
}

async function findInProject(tx: Tx, project: FoundProject, field: string, key: string) {
  const wanted = readKey(key);
  const [row] =
    wanted?.project === project.key
      ? await tx
          .select()
          .from(issues)
          .where(and(eq(issues.projectId, project.id), eq(issues.number, wanted.number)))
      : [];
  if (!row) throw invalid({ [field]: `${key} is not an issue in ${project.name}` });
  return row;
}

async function findOpenSprint(tx: Tx, project: FoundProject, id: string) {
  const [sprint] = await tx
    .select({ id: sprints.id, name: sprints.name, state: sprints.state })
    .from(sprints)
    .where(and(eq(sprints.projectId, project.id), eq(sprints.id, id)));
  if (!sprint) throw invalid({ sprintId: `Choose a sprint in ${project.name}` });
  if (sprint.state === 'completed') {
    throw invalid({ sprintId: `${sprint.name} is completed. Choose an active or planned sprint` });
  }
  return sprint;
}

/** Only a story, task or bug has a sprint of its own. */
function requireSprintFits(type: IssueType) {
  if (type === 'epic') throw invalid({ sprintId: "An epic can't be in a sprint. Its issues can" });
  if (type === 'subtask') {
    throw invalid({ sprintId: 'A subtask is always in the sprint of the issue it belongs to' });
  }
}

/** Two levels below an epic at most: epic, then story, task or bug, then subtask. */
function requireNesting(type: IssueType, parent: ParentRow | null) {
  if (type === 'epic' && parent) {
    throw invalid({ parent: "An epic can't belong to another issue" });
  }
  if (type === 'subtask' && (!parent || parent.type === 'epic' || parent.type === 'subtask')) {
    throw invalid({ parent: 'A subtask must belong to a story, task or bug' });
  }
  if (type !== 'epic' && type !== 'subtask' && parent && parent.type !== 'epic') {
    throw invalid({ parent: `A ${type} can only belong to an epic` });
  }
}

async function requireChildrenFit(tx: Tx, issue: IssueRow, type: IssueType) {
  const [child] = await tx
    .select({ type: issues.type })
    .from(issues)
    .where(eq(issues.parentId, issue.id))
    .limit(1);
  if (!child) return;
  if (child.type === 'subtask' && (type === 'epic' || type === 'subtask')) {
    throw invalid({
      type: `This has subtasks, so it can't become ${type === 'epic' ? 'an' : 'a'} ${type}`,
    });
  }
  if (child.type !== 'subtask' && type !== 'epic') {
    throw invalid({ type: 'This epic has issues in it. Move them out first' });
  }
}

/** Gives an issue exactly these labels, creating new ones, and returns the names before and after. */
async function setLabels(tx: Tx, ctx: Ctx, projectId: string, issueId: string, names: string[]) {
  const { workspaceId } = ctx;
  const current = await tx
    .select({ id: labels.id, name: labels.name })
    .from(issueLabels)
    .innerJoin(labels, eq(labels.id, issueLabels.labelId))
    .where(eq(issueLabels.issueId, issueId))
    .orderBy(asc(sql`lower(${labels.name})`));
  let wanted: typeof current = [];
  if (names.length > 0) {
    await tx
      .insert(labels)
      .values(names.map((name) => ({ workspaceId, projectId, name })))
      .onConflictDoNothing();
    const lowered = sql.join(
      names.map((name) => sql`lower(${name})`),
      sql`, `,
    );
    wanted = await tx
      .select({ id: labels.id, name: labels.name })
      .from(labels)
      .where(and(eq(labels.projectId, projectId), sql`lower(${labels.name}) in (${lowered})`))
      .orderBy(asc(sql`lower(${labels.name})`));
  }
  const has = (list: typeof current, id: string) => list.some((label) => label.id === id);
  const removed = current.filter((label) => !has(wanted, label.id));
  const added = wanted.filter((label) => !has(current, label.id));
  if (removed.length > 0) {
    await tx.delete(issueLabels).where(
      and(
        eq(issueLabels.issueId, issueId),
        inArray(
          issueLabels.labelId,
          removed.map((label) => label.id),
        ),
      ),
    );
  }
  if (added.length > 0) {
    await tx
      .insert(issueLabels)
      .values(added.map((label) => ({ workspaceId, issueId, labelId: label.id })));
  }
  return {
    changed: removed.length + added.length > 0,
    before: current.map((label) => label.name),
    after: wanted.map((label) => label.name),
  };
}

export type NewIssue = Omit<z.infer<typeof createIssueBody>, 'project'>;
export type IssueChanges = Omit<z.infer<typeof updateIssueBody>, 'version'>;

export async function createIssue(ctx: Ctx, input: z.infer<typeof createIssueBody>) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, input.project, { lock: true });
    const id = await createIn(tx, ctx, project, input);
    return describeIssue(tx, ctx, project, id);
  });
}

// A project draft can carry a size written in the document, including older values.
type IssueToInsert = Omit<NewIssue, 'points'> & { points?: number | null | undefined };

/** The project must be locked. Returns the new issue's id. Its subtasks are created with it. */
export async function createIn(tx: Tx, ctx: Ctx, project: FoundProject, input: IssueToInsert) {
  requirePermission(ctx, 'issue.write', project);
  requireOpenProject(project);
  const status = input.statusId
    ? await findStatus(tx, project, input.statusId)
    : await firstStatus(tx, project);
  if (project.workflow === 'restricted') {
    requireStart(project, status, await allStatuses(tx, project));
  }
  if (input.assigneeId) await findAssignee(tx, project, input.assigneeId);
  const parent = input.parent ? await findParent(tx, project, input.parent) : null;
  requireNesting(input.type, parent);
  if (input.subtasks?.length && (input.type === 'epic' || input.type === 'subtask')) {
    throw invalid({ subtasks: 'Only a story, task or bug can have subtasks' });
  }
  if (input.sprintId) {
    requireSprintFits(input.type);
    await findOpenSprint(tx, project, input.sprintId);
  }

  const [counter] = await tx
    .update(projects)
    .set({ nextIssueNumber: sql`${projects.nextIssueNumber} + 1` })
    .where(eq(projects.id, project.id))
    .returning({ next: projects.nextIssueNumber });
  const [last] = await tx
    .select({ rank: issues.rank })
    .from(issues)
    .where(eq(issues.projectId, project.id))
    .orderBy(desc(issues.rank))
    .limit(1);
  const [issue] = await tx
    .insert(issues)
    .values({
      workspaceId: ctx.workspaceId,
      projectId: project.id,
      number: counter!.next - 1,
      type: input.type,
      title: input.title,
      description: input.description ?? '',
      statusId: status.id,
      priority: input.priority ?? 'medium',
      points: input.points ?? null,
      estimateMinutes: input.estimateMinutes ?? null,
      dueOn: input.dueOn ?? null,
      assigneeId: input.assigneeId ?? null,
      reporterId: ctx.userId,
      parentId: parent?.id ?? null,
      sprintId: input.sprintId ?? null,
      rank: generateKeyBetween(last?.rank ?? null, null),
      completedAt: status.category === 'done' ? new Date() : null,
    })
    .returning();
  if (input.labels) await setLabels(tx, ctx, project.id, issue!.id, input.labels);
  await record(tx, ctx, {
    projectId: project.id,
    issueId: issue!.id,
    action: 'issue.created',
    newValue: { type: input.type, title: input.title },
  });
  await attachTo(tx, ctx, project, issue!.id, input.attachments ?? []);
  // One after the other, so their numbers and their order are those the person gave.
  for (const { title } of input.subtasks ?? []) {
    const parentKey = `${project.key}-${issue!.number}`;
    await createIn(tx, ctx, project, { type: 'subtask', title, parent: parentKey });
  }
  if (input.sprintId) await saveToday(tx, project.id);
  return issue!.id;
}

async function findParent(tx: Tx, project: FoundProject, key: string) {
  const parent = await findInProject(tx, project, 'parent', key);
  if (parent.archivedAt) throw invalid({ parent: `${key} is archived. Restore it first` });
  return parent;
}

type Change = { field: string; oldValue: unknown; newValue: unknown };

export async function updateIssue(
  ctx: Ctx,
  key: string,
  { version, ...input }: IssueChanges & { version?: number },
) {
  return withWorkspace(ctx, (tx) => updateIn(tx, ctx, key, input, version));
}

export async function updateIn(
  tx: Tx,
  ctx: Ctx,
  key: string,
  input: IssueChanges,
  version?: number,
) {
  const found = await openForChange(tx, ctx, key);
  const { project, issue } = found;
  await requireCurrent(tx, ctx, found, version);
  const before = await describeIssue(tx, ctx, project, issue.id);
  const changes: Change[] = [];
  const set: Partial<typeof issues.$inferInsert> = {};

  const plain = ['title', 'description', 'priority', 'points', 'estimateMinutes', 'dueOn'] as const;
  for (const field of plain) {
    const value = input[field];
    if (value === undefined || value === issue[field]) continue;
    Object.assign(set, { [field]: value });
    changes.push({ field, oldValue: issue[field], newValue: value });
  }

  const type = input.type ?? issue.type;
  let parent: ParentRow | null = null;
  if (input.parent) parent = await findParent(tx, project, input.parent);
  else if (input.parent === undefined && issue.parentId) {
    [parent = null] = await tx.select().from(issues).where(eq(issues.id, issue.parentId));
  }
  if (type !== issue.type || (parent?.id ?? null) !== issue.parentId) {
    requireNesting(type, parent);
    if (type !== issue.type) {
      await requireChildrenFit(tx, issue, type);
      set.type = type;
      changes.push({ field: 'type', oldValue: issue.type, newValue: type });
    }
    if ((parent?.id ?? null) !== issue.parentId) {
      set.parentId = parent?.id ?? null;
      changes.push({
        field: 'parent',
        oldValue: before.parent && { key: before.parent.key, title: before.parent.title },
        newValue: parent && { key: `${project.key}-${parent.number}`, title: parent.title },
      });
    }
  }

  if (input.statusId !== undefined && input.statusId !== issue.statusId) {
    const after = afterOf(project, issue, input);
    changes.push(await changeStatus(tx, ctx, project, before, input.statusId, set, after));
  }
  changes.push(...(await changeSprint(tx, project, before, type, input.sprintId, set)));
  if (input.assigneeId !== undefined && input.assigneeId !== issue.assigneeId) {
    const assignee = input.assigneeId && (await findAssignee(tx, project, input.assigneeId));
    set.assigneeId = input.assigneeId;
    changes.push({ field: 'assignee', oldValue: before.assignee, newValue: assignee });
  }
  if (input.labels) {
    const result = await setLabels(tx, ctx, project.id, issue.id, input.labels);
    if (result.changed) {
      changes.push({ field: 'labels', oldValue: result.before, newValue: result.after });
    }
  }
  if (changes.length === 0) return before;
  await save(tx, ctx, issue, set, changes);
  return describeIssue(tx, ctx, project, issue.id);
}

type Before = Awaited<ReturnType<typeof describeIssue>>;

/** Finishing sets the date it was completed, and reopening clears it. */
async function changeStatus(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  before: Before,
  statusId: string,
  set: Partial<typeof issues.$inferInsert>,
  after: IssueAfter,
): Promise<Change> {
  const status = await findStatus(tx, project, statusId);
  if (project.workflow === 'restricted') {
    const refusal = await decideMove(tx, ctx, project, {
      workflow: await readWorkflow(tx, project),
      from: before.status,
      to: status,
      issue: after,
      all: await allStatuses(tx, project),
    });
    if (refusal) refuse(refusal);
  }
  set.statusId = status.id;
  if (status.category !== 'done') set.completedAt = null;
  else if (before.status.category !== 'done') set.completedAt = new Date();
  return { field: 'status', oldValue: before.status, newValue: status };
}

/**
 * Moves between sprints and the backlog. Also keeps the sprint right when something else changed: an
 * open issue is never left in a completed sprint, where no list of open work would show it.
 */
async function changeSprint(
  tx: Tx,
  project: FoundProject,
  before: Before,
  type: IssueType,
  sprintId: string | null | undefined,
  set: Partial<typeof issues.$inferInsert>,
): Promise<Change[]> {
  let next = before.sprint;
  if (sprintId !== undefined && sprintId !== (before.sprint?.id ?? null)) {
    if (sprintId || type === 'subtask') requireSprintFits(type);
    next = sprintId ? await findOpenSprint(tx, project, sprintId) : null;
  }
  const done = 'completedAt' in set ? set.completedAt !== null : before.status.category === 'done';
  if (type === 'epic' || (next?.state === 'completed' && !done)) next = null;
  // A subtask follows its parent, so nothing is kept on the subtask itself.
  if (type === 'subtask') {
    if (before.type !== 'subtask') set.sprintId = null;
    return [];
  }
  if (before.type === type && next?.id === before.sprint?.id) return [];
  set.sprintId = next?.id ?? null;
  if (next?.id === before.sprint?.id) return [];
  const show = (sprint: Before['sprint']) => sprint && { id: sprint.id, name: sprint.name };
  return [{ field: 'sprint', oldValue: show(before.sprint), newValue: show(next) }];
}

const countsInSprint = ['status', 'points', 'type', 'sprint'];

async function save(
  tx: Tx,
  ctx: Ctx,
  issue: IssueRow,
  set: Partial<typeof issues.$inferInsert>,
  changes: Change[],
) {
  await tx
    .update(issues)
    .set({ ...set, version: issue.version + 1, updatedAt: new Date() })
    .where(eq(issues.id, issue.id));
  for (const change of changes) {
    await record(tx, ctx, {
      projectId: issue.projectId,
      issueId: issue.id,
      action: 'issue.updated',
      ...change,
    });
  }
  if (changes.some((change) => countsInSprint.includes(change.field))) {
    await saveToday(tx, issue.projectId);
  }
}

/** The rank that puts an issue beside another, or its own rank if it is already there. */
async function rankBeside(
  tx: Tx,
  project: FoundProject,
  issue: IssueRow,
  place: { after?: string | undefined; before?: string | undefined },
) {
  const field = place.after ? 'after' : 'before';
  const beside = place.after ?? place.before;
  if (!beside) return issue.rank;
  const neighbour = await findInProject(tx, project, field, beside);
  if (neighbour.id === issue.id) return issue.rank;
  const [next] = await tx
    .select({ rank: issues.rank })
    .from(issues)
    .where(
      and(
        eq(issues.projectId, project.id),
        ne(issues.id, issue.id),
        field === 'after' ? gt(issues.rank, neighbour.rank) : lt(issues.rank, neighbour.rank),
      ),
    )
    .orderBy(field === 'after' ? asc(issues.rank) : desc(issues.rank))
    .limit(1);
  const [low, high] =
    field === 'after' ? [neighbour.rank, next?.rank ?? null] : [next?.rank ?? null, neighbour.rank];
  const alreadyThere = (low === null || issue.rank > low) && (high === null || issue.rank < high);
  return alreadyThere ? issue.rank : generateKeyBetween(low, high);
}

/**
 * Changes status, sprint and order in one step. Order alone doesn't raise the version: it isn't something a
 * person edits in the issue, so it shouldn't interrupt someone who is.
 */
export async function moveIssue(ctx: Ctx, key: string, input: z.infer<typeof moveIssueBody>) {
  return withWorkspace(ctx, async (tx) => {
    const found = await openForChange(tx, ctx, key);
    const { project, issue } = found;
    await requireCurrent(tx, ctx, found, input.version);
    const rank = await rankBeside(tx, project, issue, input);
    const before = await describeIssue(tx, ctx, project, issue.id);
    const set: Partial<typeof issues.$inferInsert> = { rank };
    const changes: Change[] = [];
    if (input.statusId !== undefined && input.statusId !== issue.statusId) {
      const after = afterOf(project, issue, {});
      changes.push(await changeStatus(tx, ctx, project, before, input.statusId, set, after));
    }
    changes.push(...(await changeSprint(tx, project, before, issue.type, input.sprintId, set)));
    if (changes.length > 0) {
      await save(tx, ctx, issue, set, changes);
    } else if (rank !== issue.rank) {
      await tx.update(issues).set({ rank }).where(eq(issues.id, issue.id));
      await record(tx, ctx, {
        projectId: project.id,
        issueId: issue.id,
        action: 'issue.reordered',
        field: 'rank',
        oldValue: issue.rank,
        newValue: rank,
      });
    }
    return describeIssue(tx, ctx, project, issue.id);
  });
}

async function setArchived(
  tx: Tx,
  ctx: Ctx,
  rows: Pick<IssueRow, 'id' | 'projectId'>[],
  archivedAt: Date | null,
) {
  await tx
    .update(issues)
    .set({ archivedAt, version: sql`${issues.version} + 1`, updatedAt: new Date() })
    .where(
      inArray(
        issues.id,
        rows.map((row) => row.id),
      ),
    );
  for (const row of rows) {
    await record(tx, ctx, {
      projectId: row.projectId,
      issueId: row.id,
      action: archivedAt ? 'issue.archived' : 'issue.restored',
    });
  }
  await saveToday(tx, rows[0]!.projectId);
}

/** Subtasks go with their parent, because nothing would show them without it. */
export const archiveIssue = (ctx: Ctx, key: string) =>
  withWorkspace(ctx, (tx) => archiveIn(tx, ctx, key));

export async function archiveIn(tx: Tx, ctx: Ctx, key: string) {
  const { project, issue } = await openForChange(tx, ctx, key);
  if (!issue.archivedAt) {
    const subtasks = await tx
      .select()
      .from(issues)
      .where(
        and(eq(issues.parentId, issue.id), eq(issues.type, 'subtask'), isNull(issues.archivedAt)),
      );
    await setArchived(tx, ctx, [issue, ...subtasks], new Date());
  }
  return describeIssue(tx, ctx, project, issue.id);
}

/** Also restores the subtasks archived in the same step, but not those archived before it. */
export const restoreIssue = (ctx: Ctx, key: string) =>
  withWorkspace(ctx, (tx) => restoreIn(tx, ctx, key));

export async function restoreIn(tx: Tx, ctx: Ctx, key: string) {
  const { project, issue } = await openForChange(tx, ctx, key);
  if (issue.archivedAt) {
    if (issue.type === 'subtask') {
      const [parent] = await tx.select().from(issues).where(eq(issues.id, issue.parentId!));
      if (parent!.archivedAt) {
        const parentKey = `${project.key}-${parent!.number}`;
        throw conflict(
          'parent_archived',
          `Its parent ${parentKey} is archived. Restore that first.`,
        );
      }
    }
    const subtasks = await tx
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.parentId, issue.id),
          eq(issues.type, 'subtask'),
          eq(issues.archivedAt, issue.archivedAt),
        ),
      );
    await setArchived(tx, ctx, [issue, ...subtasks], null);
    // Its sprint may have been completed while it was archived.
    const before = await describeIssue(tx, ctx, project, issue.id);
    const set: Partial<typeof issues.$inferInsert> = {};
    const changes = await changeSprint(tx, project, before, issue.type, undefined, set);
    if (changes.length > 0) {
      await save(tx, ctx, { ...issue, version: before.version }, set, changes);
    }
  }
  return describeIssue(tx, ctx, project, issue.id);
}
