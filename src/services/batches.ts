import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { IssueType, priority } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import { activity, automationRules, projects, users } from '../db/schema.js';
import { commentIn } from './comments.js';
import type { Ctx } from './context.js';
import { AppError, conflict, invalid } from './errors.js';
import { findIssue, readKey } from './issue-views.js';
import {
  archiveIn,
  createIn,
  restoreIn,
  updateIn,
  type IssueChanges,
  type NewIssue,
} from './issues.js';
import { findParentKey, findPerson, findProjectKey, findSprints, findStatuses } from './names.js';
import { findProject, type FoundProject } from './projects.js';
import { once } from './request-keys.js';
import { shortIssues } from './search.js';

/*
 * Changes to several issues at once, with names instead of ids. Each runs the same steps as a change
 * in the web app, all in one transaction, so one bad issue undoes the rest.
 */

type NamedFields = {
  title?: string | undefined;
  description?: string | undefined;
  type?: IssueType | undefined;
  status?: string | undefined;
  priority?: z.infer<typeof priority> | undefined;
  points?: number | null | undefined;
  estimateMinutes?: number | null | undefined;
  dueOn?: string | null | undefined;
  /** Empty for nobody. */
  assignee?: string | null | undefined;
  /** A key or a title. Empty for none. */
  parent?: string | null | undefined;
  /** A name, or "current". Empty for the backlog. */
  sprint?: string | null | undefined;
};
export type NamedIssue = NamedFields & { title: string; labels?: string[] | undefined };
export type NamedChanges = NamedFields & {
  addLabels?: string[] | undefined;
  removeLabels?: string[] | undefined;
};

/** The same fields with ids, as the web app sends them. */
async function withIds(tx: Tx, ctx: Ctx, project: FoundProject, fields: NamedFields) {
  const { status, assignee, parent, sprint, ...rest } = fields;
  const result: IssueChanges = {};
  for (const [name, value] of Object.entries(rest)) {
    if (value !== undefined) Object.assign(result, { [name]: value });
  }
  if (status !== undefined) result.statusId = (await findStatuses(tx, project, status))[0]!.id;
  if (assignee !== undefined) {
    result.assigneeId =
      assignee === null ? null : (await findPerson(tx, ctx, 'assignee', assignee, { project })).id;
  }
  if (parent !== undefined) {
    result.parent = parent === null ? null : await findParentKey(tx, project, 'parent', parent);
  }
  if (sprint !== undefined) {
    result.sprintId =
      sprint === null || sprint.trim().toLowerCase() === 'backlog'
        ? null
        : (await findSprints(tx, project, 'sprint', sprint))[0]!.id;
  }
  return result;
}

/** Says which one of several was refused, and that the others were not changed either. */
async function each<T>(
  items: T[],
  nameOf: (item: T, index: number) => string,
  work: (item: T) => Promise<void>,
) {
  for (const [index, item] of items.entries()) {
    try {
      await work(item);
    } catch (error) {
      if (!(error instanceof AppError) || items.length === 1) throw error;
      const message = `${nameOf(item, index)}: ${error.message} Nothing was changed for any of the ${items.length} issues.`;
      throw new AppError(error.status, error.code, message, error.details);
    }
  }
}

export async function createIssues(
  ctx: Ctx,
  input: { project: string; issues: NamedIssue[]; requestId?: string | undefined },
) {
  const { requestId, ...request } = input;
  return withWorkspace(ctx, (tx) =>
    once(tx, ctx, requestId, { tool: 'create_issues', input: request }, async () => {
      const key = await findProjectKey(tx, ctx, input.project);
      const project = await findProject(tx, ctx, key, { lock: true });
      const ids: string[] = [];
      // In order, so an issue can name an epic created before it in the same call.
      await each(
        input.issues,
        (issue, index) => `Issue ${index + 1} ("${issue.title}")`,
        async ({ labels, ...fields }) => {
          const type: IssueType = fields.type ?? 'task';
          const issue: NewIssue = {
            ...(await withIds(tx, ctx, project, fields)),
            title: fields.title,
            type,
            ...(labels ? { labels } : {}),
          };
          ids.push(await createIn(tx, ctx, project, issue));
        },
      );
      return { issues: await shortIssues(tx, ids) };
    }),
  );
}

/** Finds the issues and locks their projects, always in one order so two batches can't block each other. */
async function openAll(tx: Tx, ctx: Ctx, given: string[]) {
  const keys = [...new Set(given.map((key) => key.trim().toUpperCase()))];
  const wanted = keys.map((key) => {
    const read = readKey(key);
    if (!read) throw invalid({ keys: `"${key}" is not an issue key. Use one such as MED-42.` });
    return read;
  });
  const projectKeys = [...new Set(wanted.map((key) => key.project))].sort();
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(inArray(projects.key, projectKeys))
    .orderBy(asc(projects.key))
    .for('update');
  const found: Awaited<ReturnType<typeof findIssue>>[] = [];
  await each(
    keys,
    (key) => key,
    async (key) => void found.push(await findIssue(tx, ctx, key)),
  );
  return keys.map((key, index) => ({ key, ...found[index]! }));
}

/** Who changed an issue last and how, in words. */
async function lastChange(tx: Tx, issueId: string) {
  const [last] = await tx
    .select({
      by: users.name,
      token: activity.accessTokenId,
      rule: automationRules.name,
      action: activity.action,
      field: activity.field,
      newValue: activity.newValue,
    })
    .from(activity)
    .innerJoin(users, eq(users.id, activity.actorId))
    .leftJoin(automationRules, eq(automationRules.id, activity.automationRuleId))
    .where(
      and(
        eq(activity.issueId, issueId),
        sql`${activity.action} like 'issue.%' and ${activity.action} <> 'issue.reordered'`,
      ),
    )
    .orderBy(desc(activity.createdAt), sql`${activity.field} = 'status' desc nulls last`)
    .limit(1);
  // Only someone who may change the issue gets here, and they may see rules too.
  const who = last!.token
    ? `Claude for ${last!.by}`
    : last!.rule
      ? `Rule '${last!.rule}', for ${last!.by},`
      : last!.by;
  if (last!.field === 'status') return `${who} moved it to ${(last!.newValue as Name).name}.`;
  if (last!.field) return `${who} changed its ${fieldNames[last!.field] ?? last!.field}.`;
  return `${who} ${last!.action.slice('issue.'.length)} it.`;
}
type Name = { name: string };
const fieldNames: Record<string, string> = { dueOn: 'due date', estimateMinutes: 'time estimate' };

export async function updateIssues(
  ctx: Ctx,
  input: { keys: string[]; changes: NamedChanges; expectedVersion?: number | undefined },
) {
  const { addLabels = [], removeLabels = [], ...fields } = input.changes;
  return withWorkspace(ctx, async (tx) => {
    const all = await openAll(tx, ctx, input.keys);
    if (all.length > 1) {
      if (input.expectedVersion !== undefined) {
        throw invalid({ expected_version: 'Use expected_version with one issue at a time.' });
      }
      if (fields.title !== undefined || fields.description !== undefined) {
        throw invalid({
          changes: 'Change a title or description for one issue at a time, not for several.',
        });
      }
    }
    await each(
      all,
      ({ key }) => key,
      async ({ key, project, issue }) => {
        if (input.expectedVersion !== undefined && input.expectedVersion !== issue.version) {
          throw conflict(
            'version_conflict',
            `${key} changed since you read it (you have version ${input.expectedVersion}, it is now ${issue.version}). ${await lastChange(tx, issue.id)} Read it again before updating.`,
          );
        }
        const changes = await withIds(tx, ctx, project, fields);
        if (addLabels.length + removeLabels.length > 0) {
          changes.labels = await changedLabels(tx, issue.id, addLabels, removeLabels);
        }
        await updateIn(tx, ctx, key, changes);
      },
    );
    return {
      issues: await shortIssues(
        tx,
        all.map(({ issue }) => issue.id),
      ),
    };
  });
}

async function changedLabels(tx: Tx, issueId: string, add: string[], remove: string[]) {
  const { rows } = await tx.execute<{ name: string }>(
    sql`select l.name from issue_labels il join labels l on l.id = il.label_id where il.issue_id = ${issueId}`,
  );
  const lower = (names: string[]) => names.map((name) => name.toLowerCase());
  const kept = rows
    .map((row) => row.name)
    .filter((name) => !lower([...remove, ...add]).includes(name.toLowerCase()));
  const names = [...kept, ...add];
  if (names.length > 20) throw invalid({ add_labels: 'An issue can have 20 labels at most.' });
  return names;
}

export async function archiveIssues(ctx: Ctx, input: { keys: string[]; archived: boolean }) {
  return withWorkspace(ctx, async (tx) => {
    const all = await openAll(tx, ctx, input.keys);
    // Subtasks last: they come back with their parent, and can't come back without it.
    const isSubtask = (item: (typeof all)[number]) => Number(item.issue.type === 'subtask');
    await each(
      [...all].sort((a, b) => isSubtask(a) - isSubtask(b)),
      ({ key }) => key,
      async ({ key }) =>
        void (await (input.archived ? archiveIn(tx, ctx, key) : restoreIn(tx, ctx, key))),
    );
    return {
      issues: await shortIssues(
        tx,
        all.map(({ issue }) => issue.id),
      ),
    };
  });
}

export async function addCommentOnce(
  ctx: Ctx,
  input: { key: string; body: string; requestId?: string | undefined },
) {
  const { requestId, ...request } = input;
  return withWorkspace(ctx, (tx) =>
    once(tx, ctx, requestId, { tool: 'add_comment', input: request }, async () => {
      const { id, at } = await commentIn(tx, ctx, input.key, input.body);
      return { id, at };
    }),
  );
}
