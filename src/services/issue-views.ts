import { and, asc, desc, eq, isNull, notInArray, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import type { issueActivityQuery, IssueType } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import {
  activity,
  automationRules,
  boardColumns,
  comments,
  issueLabels,
  issues,
  labels,
  sprints,
  statuses,
  users,
} from '../db/schema.js';
import { showRule } from './automation/shown.js';
import { branchName } from './branch-name.js';
import type { Ctx } from './context.js';
import { notFound } from './errors.js';
import { attachmentsOn } from './files/shown.js';
import { pullsOnCards, pullsOnIssue } from './github/pull-views.js';
import { permissionsInProject } from './permissions.js';
import { findProject, type FoundProject } from './projects.js';
import { movesFor, readWorkflow, statusesFrom } from './workflow.js';
import { summarise } from './sprint-views.js';
import { timeOnIssue, visibleHistory } from './time-access.js';

export type IssueRow = typeof issues.$inferSelect;

/** The project key and number in "MED-42", or nothing if it isn't an issue key. */
export function readKey(key: string) {
  const match = /^([A-Z][A-Z0-9]{1,9})-([1-9]\d{0,8})$/.exec(key.trim().toUpperCase());
  return match ? { project: match[1]!, number: Number(match[2]) } : undefined;
}

/** The issue and its project, or "not found" if you can't know it exists. */
export async function findIssue(
  tx: Tx,
  ctx: Ctx,
  key: string,
  options: { lock?: boolean | 'share' } = {},
) {
  const wanted = readKey(key);
  if (!wanted) throw notFound('This issue');
  const project = await findProject(tx, ctx, wanted.project, { ...options, what: 'This issue' });
  const [issue] = await tx
    .select()
    .from(issues)
    .where(and(eq(issues.projectId, project.id), eq(issues.number, wanted.number)));
  if (!issue) throw notFound('This issue');
  return { project, issue };
}

const status = { id: statuses.id, name: statuses.name, category: statuses.category };
const rule = { id: automationRules.id, name: automationRules.name };
const assignees = alias(users, 'assignees');
export const parents = alias(issues, 'parents');
/** A subtask is in its parent's sprint. For queries that join parents. */
export const sprintOf = sql`case when ${issues.type} = 'subtask' then ${parents.sprintId} else ${issues.sprintId} end`;

type ClaudeMark = { action: 'created' | 'moved' | 'updated' | 'restored'; at: string; by: string };

/**
 * What to show on a card or row when Claude made the latest change in the last 24 hours. A change by
 * a person clears it. Comments and order don't count, because they don't change the issue itself.
 */
export const claudeMark = sql<ClaudeMark | null>`(
  select case when a.access_token_id is not null and a.created_at > now() - interval '24 hours'
    then json_build_object('at', a.created_at, 'by', u.name, 'action', case
      when a.action = 'issue.created' then 'created'
      when a.action = 'issue.restored' then 'restored'
      when exists (select 1 from activity s where s.issue_id = a.issue_id
        and s.request_id = a.request_id and s.field = 'status') then 'moved'
      else 'updated' end) end
  from activity a join users u on u.id = a.actor_id
  where a.issue_id = ${issues.id} and a.action like 'issue.%' and a.action <> 'issue.reordered'
  order by a.created_at desc limit 1)`;
export const showMark = (mark: ClaudeMark | null) =>
  mark && { ...mark, at: new Date(mark.at).toISOString() };

/** Everything the Issue screen shows, apart from its comments and history. */
export async function describeIssue(tx: Tx, ctx: Ctx, project: FoundProject, issueId: string) {
  const keyOf = (number: number) => `${project.key}-${number}`;
  const [found] = await tx
    .select({
      issue: issues,
      status,
      assignee: { id: assignees.id, name: assignees.name },
      reporter: { id: users.id, name: users.name },
      parent: { number: parents.number, title: parents.title, type: parents.type },
      sprint: { id: sprints.id, name: sprints.name, state: sprints.state },
    })
    .from(issues)
    .innerJoin(statuses, eq(statuses.id, issues.statusId))
    .innerJoin(users, eq(users.id, issues.reporterId))
    .leftJoin(assignees, eq(assignees.id, issues.assigneeId))
    .leftJoin(parents, eq(parents.id, issues.parentId))
    .leftJoin(sprints, sql`${sprints.id} = ${sprintOf}`)
    .where(eq(issues.id, issueId));
  const { issue, parent } = found!;
  const labelRows = await tx
    .select({ name: labels.name })
    .from(issueLabels)
    .innerJoin(labels, eq(labels.id, issueLabels.labelId))
    .where(eq(issueLabels.issueId, issueId))
    .orderBy(asc(sql`lower(${labels.name})`));
  const children = await tx
    .select({
      number: issues.number,
      type: issues.type,
      title: issues.title,
      status,
      assignee: { id: assignees.id, name: assignees.name },
      claude: claudeMark,
    })
    .from(issues)
    .innerJoin(statuses, eq(statuses.id, issues.statusId))
    .leftJoin(assignees, eq(assignees.id, issues.assigneeId))
    .where(and(eq(issues.parentId, issueId), isNull(issues.archivedAt)))
    .orderBy(asc(issues.number));
  const [last] = await tx
    .select({
      at: activity.createdAt,
      by: { id: users.id, name: users.name },
      accessTokenId: activity.accessTokenId,
      rule,
    })
    .from(activity)
    .innerJoin(users, eq(users.id, activity.actorId))
    .leftJoin(automationRules, eq(automationRules.id, activity.automationRuleId))
    // Not everyone may know about time or pull requests, and neither changes the issue itself.
    .where(
      and(
        eq(activity.issueId, issueId),
        sql`split_part(${activity.action}, '.', 1) not in ('time', 'development')`,
      ),
    )
    .orderBy(desc(activity.createdAt))
    .limit(1);
  const pullRequests = await pullsOnIssue(tx, ctx, project, issueId);
  const everyStatus = await tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(eq(statuses.projectId, project.id))
    .orderBy(asc(statuses.position));
  const moves = await movesFor(tx, ctx, project, {
    from: found!.status,
    all: everyStatus,
    issue: {
      id: issue.id,
      key: keyOf(issue.number),
      assigneeId: issue.assigneeId,
      points: issue.points,
      estimateMinutes: issue.estimateMinutes,
      dueOn: issue.dueOn,
      description: issue.description,
    },
  });
  return {
    moves,
    id: issue.id,
    key: keyOf(issue.number),
    project: { key: project.key, name: project.name },
    type: issue.type,
    title: issue.title,
    branch: branchName(keyOf(issue.number), issue.title),
    description: issue.description,
    status: found!.status,
    priority: issue.priority,
    points: issue.points,
    estimateMinutes: issue.estimateMinutes,
    time: await timeOnIssue(tx, ctx, project, issueId),
    dueOn: issue.dueOn,
    assignee: found!.assignee,
    reporter: found!.reporter,
    parent: parent && { key: keyOf(parent.number), title: parent.title, type: parent.type },
    sprint: found!.sprint,
    labels: labelRows.map((label) => label.name),
    children: children.map(({ number, claude, ...child }) => ({
      key: keyOf(number),
      ...child,
      claude: showMark(claude),
    })),
    ...(pullRequests ? { pullRequests } : {}),
    attachments: await attachmentsOn(tx, ctx, project, issueId),
    version: issue.version,
    archived: issue.archivedAt !== null,
    createdAt: issue.createdAt.toISOString(),
    completedAt: issue.completedAt?.toISOString() ?? null,
    lastChange: {
      at: last!.at.toISOString(),
      by: last!.by,
      throughClaude: last!.accessTokenId !== null,
      rule: showRule(ctx, project, last!.rule),
    },
    permissions: permissionsInProject(ctx, project),
  };
}

export async function getIssue(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => {
    const { project, issue } = await findIssue(tx, ctx, key);
    return describeIssue(tx, ctx, project, issue.id);
  });
}

/** Without a sprint, finished issues leave the board after this long. */
const doneFor = sql.raw(`interval '14 days'`);
/** What a card limit counts, whatever the board is filtered by. */
const cardTypes: IssueType[] = ['story', 'task', 'bug'];

export async function getBoard(ctx: Ctx, key: string, types: IssueType[]) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    const here = and(eq(issues.projectId, project.id), isNull(issues.archivedAt));
    const [sprint] = await summarise(
      tx,
      and(eq(sprints.projectId, project.id), eq(sprints.state, 'active')),
    );
    // An epic has no sprint, so it shows when one of its issues is in this one.
    const shown = sprint
      ? sql`(${sprintOf} = ${sprint.id} or (${issues.type} = 'epic' and exists (
          select 1 from issues c where c.parent_id = ${issues.id} and c.sprint_id = ${sprint.id}
            and c.archived_at is null)))`
      : sql`(${statuses.category} <> 'done' or ${issues.completedAt} > now() - ${doneFor})`;
    const count = (from: SQL) => sql<number>`(select count(*)::int from ${from})`;
    const subtasks = sql`issues c join statuses s on s.id = c.status_id
      where c.parent_id = ${issues.id} and c.type = 'subtask' and c.archived_at is null`;
    const columns = await tx
      .select({
        id: boardColumns.id,
        name: boardColumns.name,
        minCards: boardColumns.minCards,
        maxCards: boardColumns.maxCards,
      })
      .from(boardColumns)
      .where(eq(boardColumns.projectId, project.id))
      .orderBy(asc(boardColumns.position), asc(boardColumns.id));
    const columnStatuses = await tx
      .select({ ...status, columnId: statuses.columnId })
      .from(statuses)
      .where(eq(statuses.projectId, project.id))
      .orderBy(asc(statuses.position), asc(statuses.id));
    const rows = await tx
      .select({
        id: issues.id,
        statusId: issues.statusId,
        number: issues.number,
        type: issues.type,
        title: issues.title,
        priority: issues.priority,
        points: issues.points,
        dueOn: issues.dueOn,
        version: issues.version,
        assignee: { id: assignees.id, name: assignees.name },
        parent: { number: parents.number, title: parents.title },
        sprintId: issues.sprintId,
        comments: count(sql`comments m where m.issue_id = ${issues.id} and m.deleted_at is null`),
        subtasks: {
          total: count(subtasks),
          done: count(sql`${subtasks} and s.category = 'done'`),
        },
        claude: claudeMark,
      })
      .from(issues)
      .innerJoin(statuses, eq(statuses.id, issues.statusId))
      .leftJoin(assignees, eq(assignees.id, issues.assigneeId))
      .leftJoin(parents, eq(parents.id, issues.parentId))
      .where(and(here, sql`${issues.type} in ${types}`, shown))
      .orderBy(asc(issues.rank));
    const hasIssues = rows.length > 0 || (await tx.$count(issues, here)) > 0;

    const pulls = await pullsOnCards(
      tx,
      ctx,
      project,
      rows.map((row) => row.id),
    );

    const cards = rows.map(({ id, number, parent, claude, ...card }) => ({
      ...card,
      claude: showMark(claude),
      key: `${project.key}-${number}`,
      branch: branchName(`${project.key}-${number}`, card.title),
      parent: parent && { key: `${project.key}-${parent.number}`, title: parent.title },
      ...(pulls.has(id) ? { pullRequests: pulls.get(id)! } : {}),
    }));
    // A limit is about the column itself, so this count ignores the type filter, epics and subtasks.
    // "shown" asks a subtask for its parent's sprint, so both counts join parents as well.
    const counted = await tx
      .select({ statusId: issues.statusId, cards: sql<number>`count(*)::int` })
      .from(issues)
      .innerJoin(statuses, eq(statuses.id, issues.statusId))
      .leftJoin(parents, eq(parents.id, issues.parentId))
      .where(and(here, sql`${issues.type} in ${cardTypes}`, shown))
      .groupBy(issues.statusId);
    const cardsIn = new Map(counted.map((row) => [row.statusId, row.cards]));
    const allowed = await readWorkflow(tx, project);
    // Every status on the board, which is where a card can be dropped.
    const workflow = project.workflow === 'restricted' ? columnStatuses : [];
    const [away] = await tx
      .select({ issues: sql<number>`count(*)::int` })
      .from(issues)
      .innerJoin(statuses, eq(statuses.id, issues.statusId))
      .leftJoin(parents, eq(parents.id, issues.parentId))
      .where(and(here, sql`${issues.type} in ${cardTypes}`, shown, isNull(statuses.columnId)));
    return {
      hasIssues,
      sprint: sprint ?? null,
      columns: columns.map((column) => {
        const mine = columnStatuses.filter((item) => item.columnId === column.id);
        const inColumn = new Set(mine.map((item) => item.id));
        return {
          ...column,
          statuses: mine.map((item) => ({ id: item.id, name: item.name, category: item.category })),
          cards: mine.reduce((total, item) => total + (cardsIn.get(item.id) ?? 0), 0),
          issues: cards.filter((card) => inColumn.has(card.statusId)),
        };
      }),
      offBoard: away!.issues,
      workflow: project.workflow,
      // Only what the workflow allows, not what this person may do: a card is dimmed by where it
      // could go, and the server still decides each drop.
      moves: workflow.map((from) => ({
        fromStatusId: from.id,
        toStatusIds: statusesFrom(allowed, from.id, columnStatuses).map((to) => to.id),
      })),
    };
  });
}

export function showComment(
  ctx: Ctx,
  comment: typeof comments.$inferSelect,
  by: { id: string; name: string },
  rule: ReturnType<typeof showRule> = null,
) {
  return {
    kind: 'comment' as const,
    id: comment.id,
    at: comment.createdAt.toISOString(),
    by,
    throughClaude: comment.accessTokenId !== null,
    rule,
    body: comment.body,
    editedAt: comment.editedAt?.toISOString() ?? null,
    own: comment.authorId === ctx.userId,
  };
}

export async function getIssueActivity(
  ctx: Ctx,
  key: string,
  { show, limit }: z.infer<typeof issueActivityQuery>,
) {
  return withWorkspace(ctx, async (tx) => {
    const { project, issue } = await findIssue(tx, ctx, key);
    const person = { id: users.id, name: users.name };
    const written =
      show === 'history'
        ? []
        : await tx
            .select({ comment: comments, by: person, rule })
            .from(comments)
            .innerJoin(users, eq(users.id, comments.authorId))
            .leftJoin(automationRules, eq(automationRules.id, comments.automationRuleId))
            .where(and(eq(comments.issueId, issue.id), isNull(comments.deletedAt)))
            .orderBy(desc(comments.createdAt), desc(comments.id))
            .limit(limit + 1);
    const changes =
      show === 'comments'
        ? []
        : await tx
            .select({ change: activity, by: person, rule })
            .from(activity)
            .innerJoin(users, eq(users.id, activity.actorId))
            .leftJoin(automationRules, eq(automationRules.id, activity.automationRuleId))
            .where(
              and(
                eq(activity.issueId, issue.id),
                // The comment itself shows these.
                notInArray(activity.action, ['comment.added', 'comment.edited']),
                visibleHistory(ctx, [project]),
              ),
            )
            .orderBy(desc(activity.createdAt), desc(activity.id))
            .limit(limit + 1);
    const entries = [
      ...written.map(({ comment, by, rule }) =>
        showComment(ctx, comment, by, showRule(ctx, project, rule)),
      ),
      ...changes.map(({ change, by, rule }) => ({
        kind: 'change' as const,
        id: change.id,
        at: change.createdAt.toISOString(),
        by,
        throughClaude: change.accessTokenId !== null,
        rule: showRule(ctx, project, rule),
        throughGithub: change.githubInstallationId !== null,
        action: change.action,
        field: change.field,
        oldValue: change.oldValue,
        newValue: change.newValue,
      })),
    ].sort((a, b) => b.at.localeCompare(a.at));
    return { entries: entries.slice(0, limit), more: entries.length > limit };
  });
}
