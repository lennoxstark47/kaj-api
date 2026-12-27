import { and, asc, desc, eq, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  completeSprintBody,
  createSprintBody,
  startSprintBody,
  updateSprintBody,
} from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import { issues, projects, sprints, statuses } from '../db/schema.js';
import { record } from './activity.js';
import type { Ctx } from './context.js';
import { brokenUniqueRule, conflict, invalid, notFound } from './errors.js';
import { findProjectKey, findSprints } from './names.js';
import { requirePermission } from './permissions.js';
import { findProject, type FoundProject } from './projects.js';
import { once } from './request-keys.js';
import { selectRows, shortIssues, showRow } from './search.js';
import { saveToday } from './sprint-days.js';
import { summarise, type SprintRow } from './sprint-views.js';

/** Enough to plan from. The Issues screen has the rest. */
const backlogLimit = 500;

async function describeSprint(tx: Tx, id: string) {
  return (await summarise(tx, eq(sprints.id, id)))[0]!;
}

/** The active sprint first, then planned ones in the order they were made, then the latest completed. */
const sprintOrder: SQL[] = [
  sql`array_position(array['active', 'planned', 'completed'], ${sprints.state})`,
  desc(sprints.completedAt),
  asc(sprints.createdAt),
];

export async function listSprints(ctx: Ctx, key: string, state?: SprintRow['state']) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    return summarise(
      tx,
      and(eq(sprints.projectId, project.id), state ? eq(sprints.state, state) : undefined),
      sprintOrder,
    );
  });
}

/** Sprints that are not completed with their issues, and open issues in no sprint. */
export async function getBacklog(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    const open = await summarise(
      tx,
      and(eq(sprints.projectId, project.id), ne(sprints.state, 'completed')),
      sprintOrder,
    );
    const here = and(
      eq(issues.projectId, project.id),
      isNull(issues.archivedAt),
      inArray(issues.type, ['story', 'task', 'bug']),
    );
    const planned =
      open.length > 0
        ? await selectRows(tx)
            .where(
              and(
                here,
                inArray(
                  issues.sprintId,
                  open.map((sprint) => sprint.id),
                ),
              ),
            )
            .orderBy(asc(issues.rank))
        : [];
    const unplanned = and(here, isNull(issues.sprintId), ne(statuses.category, 'done'));
    const rows = await selectRows(tx)
      .where(unplanned)
      .orderBy(asc(issues.rank))
      .limit(backlogLimit);
    const [totals] = await tx
      .select({
        issues: sql<number>`count(*)::int`,
        points: sql<number>`coalesce(sum(${issues.points}), 0)::int`,
      })
      .from(issues)
      .innerJoin(statuses, eq(statuses.id, issues.statusId))
      .where(unplanned);
    return {
      sprints: open.map((sprint) => ({
        ...sprint,
        rows: planned.filter((row) => row.sprint?.id === sprint.id).map(showRow),
      })),
      backlog: { ...totals!, rows: rows.map(showRow) },
    };
  });
}

// Changes. Each locks the project first, so two starts at once can't both succeed.

function requireOpen(project: FoundProject) {
  if (project.archivedAt) {
    throw conflict('project_archived', `${project.name} is archived. Restore the project first.`);
  }
}

/** The sprint and its project, or "not found" if you can't know it exists. */
async function openForChange(tx: Tx, ctx: Ctx, id: string) {
  const what = 'This sprint';
  const [found] = await tx
    .select({ key: projects.key })
    .from(sprints)
    .innerJoin(projects, eq(projects.id, sprints.projectId))
    .where(eq(sprints.id, id));
  if (!found) throw notFound(what);
  const project = await findProject(tx, ctx, found.key, { lock: true, what });
  requirePermission(ctx, 'sprint.manage', project);
  requireOpen(project);
  // Read again, now that nobody else can change it.
  const [sprint] = await tx.select().from(sprints).where(eq(sprints.id, id));
  return { project, sprint: sprint! };
}

const requireOrder = (startsOn: string | null, endsOn: string | null) => {
  if (startsOn && endsOn && endsOn < startsOn) {
    throw invalid({ endsOn: "The end date can't be before the start date" });
  }
};

async function nameTaken<T>(name: string | undefined, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (brokenUniqueRule(error) !== 'sprints_project_name') throw error;
    const message = `This project already has a sprint called ${name}. Choose another name.`;
    throw conflict('name_taken', message, { fields: { name: message } });
  }
}

type NewSprint = z.infer<typeof createSprintBody>;

/** The project must be locked, or made in this transaction. Returns the new sprint's id. */
export async function createIn(tx: Tx, ctx: Ctx, project: FoundProject, input: NewSprint) {
  requirePermission(ctx, 'sprint.manage', project);
  requireOpen(project);
  const { name, goal = null, startsOn = null, endsOn = null } = input;
  requireOrder(startsOn, endsOn);
  const [sprint] = await tx
    .insert(sprints)
    .values({
      workspaceId: ctx.workspaceId,
      projectId: project.id,
      name,
      goal: goal || null,
      startsOn,
      endsOn,
    })
    .returning();
  await record(tx, ctx, {
    projectId: project.id,
    action: 'sprint.created',
    newValue: { id: sprint!.id, name },
  });
  return sprint!.id;
}

export const createSprint = (ctx: Ctx, key: string, input: NewSprint) =>
  nameTaken(input.name, () =>
    withWorkspace(ctx, async (tx) => {
      const project = await findProject(tx, ctx, key, { lock: true });
      return describeSprint(tx, await createIn(tx, ctx, project, input));
    }),
  );

export async function updateSprint(ctx: Ctx, id: string, input: z.infer<typeof updateSprintBody>) {
  return nameTaken(input.name, () =>
    withWorkspace(ctx, async (tx) => {
      const { project, sprint } = await openForChange(tx, ctx, id);
      if (sprint.state === 'completed') {
        throw conflict('sprint_completed', `${sprint.name} is completed, so it can't be changed.`);
      }
      const next = {
        name: input.name ?? sprint.name,
        goal: input.goal === undefined ? sprint.goal : input.goal || null,
        startsOn: input.startsOn === undefined ? sprint.startsOn : input.startsOn,
        endsOn: input.endsOn === undefined ? sprint.endsOn : input.endsOn,
      };
      requireOrder(next.startsOn, next.endsOn);
      if (sprint.state === 'active') {
        if (!next.startsOn) throw invalid({ startsOn: 'An active sprint needs a start date' });
        if (!next.endsOn) throw invalid({ endsOn: 'An active sprint needs an end date' });
      }
      const fields = ['name', 'goal', 'startsOn', 'endsOn'] as const;
      const changed = fields.filter((field) => next[field] !== sprint[field]);
      if (changed.length === 0) return describeSprint(tx, id);
      await tx.update(sprints).set(next).where(eq(sprints.id, id));
      for (const field of changed) {
        await record(tx, ctx, {
          projectId: project.id,
          action: 'sprint.updated',
          field,
          oldValue: { id, name: sprint.name, value: sprint[field] },
          newValue: { id, name: next.name, value: next[field] },
        });
      }
      return describeSprint(tx, id);
    }),
  );
}

async function startIn(
  tx: Tx,
  ctx: Ctx,
  { project, sprint }: Awaited<ReturnType<typeof openForChange>>,
  input: z.infer<typeof startSprintBody>,
) {
  if (sprint.state !== 'planned') {
    const why = sprint.state === 'active' ? 'already started' : 'completed';
    throw conflict('sprint_not_planned', `${sprint.name} is ${why}, so it can't be started.`);
  }
  const [active] = await tx
    .select({ name: sprints.name })
    .from(sprints)
    .where(and(eq(sprints.projectId, project.id), eq(sprints.state, 'active')));
  if (active) {
    throw conflict(
      'sprint_active',
      `${active.name} is still active in ${project.name}. Complete it before starting ${sprint.name}.`,
    );
  }
  const { rows } = await tx.execute<{ today: string }>(
    sql`select ((clock_timestamp() at time zone time_zone)::date)::text as today from workspaces`,
  );
  const startsOn = input.startsOn ?? sprint.startsOn ?? rows[0]!.today;
  const endsOn = input.endsOn ?? sprint.endsOn;
  if (!endsOn) throw invalid({ endsOn: `Choose an end date for ${sprint.name}` });
  requireOrder(startsOn, endsOn);
  await tx
    .update(sprints)
    .set({ state: 'active', startsOn, endsOn })
    .where(eq(sprints.id, sprint.id));
  await record(tx, ctx, {
    projectId: project.id,
    action: 'sprint.started',
    newValue: { id: sprint.id, name: sprint.name, startsOn, endsOn },
  });
  await saveToday(tx, project.id);
  return describeSprint(tx, sprint.id);
}

export const startSprint = (ctx: Ctx, id: string, input: z.infer<typeof startSprintBody>) =>
  withWorkspace(ctx, async (tx) => startIn(tx, ctx, await openForChange(tx, ctx, id), input));

/**
 * Finished issues stay in the sprint. The rest move to the backlog or a planned sprint, each with its
 * own line of history. The day's figures are saved first, so they show what was left unfinished.
 */
async function completeIn(
  tx: Tx,
  ctx: Ctx,
  { project, sprint }: Awaited<ReturnType<typeof openForChange>>,
  { moveUnfinishedTo }: z.infer<typeof completeSprintBody>,
) {
  if (sprint.state !== 'active') {
    const why = sprint.state === 'planned' ? "hasn't started" : 'is already completed';
    throw conflict('sprint_not_active', `${sprint.name} ${why}, so it can't be completed.`);
  }
  let target: { id: string; name: string } | null = null;
  if (moveUnfinishedTo !== 'backlog') {
    const [planned] = await tx
      .select({ id: sprints.id, name: sprints.name })
      .from(sprints)
      .where(
        and(
          eq(sprints.projectId, project.id),
          eq(sprints.id, moveUnfinishedTo),
          eq(sprints.state, 'planned'),
        ),
      );
    if (!planned) {
      throw invalid({
        moveUnfinishedTo: `Choose the backlog or a planned sprint in ${project.name}`,
      });
    }
    target = planned;
  }
  await saveToday(tx, project.id);
  const inSprint = await tx
    .select({ id: issues.id, category: statuses.category })
    .from(issues)
    .innerJoin(statuses, eq(statuses.id, issues.statusId))
    .where(and(eq(issues.sprintId, sprint.id), isNull(issues.archivedAt)))
    .orderBy(asc(issues.rank));
  const moved = inSprint.filter((row) => row.category !== 'done').map((row) => row.id);
  if (moved.length > 0) {
    await tx
      .update(issues)
      .set({
        sprintId: target?.id ?? null,
        version: sql`${issues.version} + 1`,
        updatedAt: new Date(),
      })
      .where(inArray(issues.id, moved));
    for (const issueId of moved) {
      await record(tx, ctx, {
        projectId: project.id,
        issueId,
        action: 'issue.updated',
        field: 'sprint',
        oldValue: { id: sprint.id, name: sprint.name },
        newValue: target,
      });
    }
  }
  await tx
    .update(sprints)
    .set({ state: 'completed', completedAt: new Date() })
    .where(eq(sprints.id, sprint.id));
  await record(tx, ctx, {
    projectId: project.id,
    action: 'sprint.completed',
    newValue: { id: sprint.id, name: sprint.name, moved: moved.length, movedTo: target },
  });
  return {
    sprint: await describeSprint(tx, sprint.id),
    finished: inSprint.length - moved.length,
    movedTo: target,
    movedIds: moved,
  };
}

export const completeSprint = (ctx: Ctx, id: string, input: z.infer<typeof completeSprintBody>) =>
  withWorkspace(ctx, async (tx) => {
    const { movedIds, ...result } = await completeIn(
      tx,
      ctx,
      await openForChange(tx, ctx, id),
      input,
    );
    return { ...result, moved: movedIds.length };
  });

// The same by name, for Claude

const findOne = async (
  tx: Tx,
  ctx: Ctx,
  input: { project: string; sprint: string },
  field = 'sprint',
) => {
  const project = await findProject(tx, ctx, await findProjectKey(tx, ctx, input.project));
  // Before looking up the name, so that someone without the role hears about the role first.
  requirePermission(ctx, 'sprint.manage', project);
  const [found] = await findSprints(tx, project, field, input.sprint);
  return found!.id;
};

export const createSprintOnce = (
  ctx: Ctx,
  { requestId, ...input }: NewSprint & { project: string; requestId?: string | undefined },
) =>
  nameTaken(input.name, () =>
    withWorkspace(ctx, (tx) =>
      once(tx, ctx, requestId, { tool: 'create_sprint', input }, async () => {
        const key = await findProjectKey(tx, ctx, input.project);
        const project = await findProject(tx, ctx, key, { lock: true });
        const id = await createIn(tx, ctx, project, input);
        return { project: project.key, sprint: await describeSprint(tx, id) };
      }),
    ),
  );

export const startNamedSprint = (
  ctx: Ctx,
  {
    project,
    sprint,
    ...dates
  }: z.infer<typeof startSprintBody> & {
    project: string;
    sprint: string;
  },
) =>
  withWorkspace(ctx, async (tx) => {
    const id = await findOne(tx, ctx, { project, sprint });
    const found = await openForChange(tx, ctx, id);
    return { project: found.project.key, sprint: await startIn(tx, ctx, found, dates) };
  });

export const completeNamedSprint = (
  ctx: Ctx,
  input: { project: string; sprint: string; moveUnfinishedTo: string },
) =>
  withWorkspace(ctx, async (tx) => {
    const id = await findOne(tx, ctx, input);
    const toBacklog = input.moveUnfinishedTo.trim().toLowerCase() === 'backlog';
    const moveUnfinishedTo = toBacklog
      ? ('backlog' as const)
      : await findOne(
          tx,
          ctx,
          { project: input.project, sprint: input.moveUnfinishedTo },
          'move_unfinished_to',
        );
    const { movedIds, ...result } = await completeIn(tx, ctx, await openForChange(tx, ctx, id), {
      moveUnfinishedTo,
    });
    return { ...result, moved: movedIds.length > 0 ? await shortIssues(tx, movedIds) : [] };
  });
