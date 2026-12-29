import { and, asc, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { backlogSuggestionsBody, IssueType, suggestionsBody } from '../../contract/index.js';
import { withWorkspace, type Tx } from '../../db/client.js';
import {
  issueLabels,
  issues,
  labels,
  memberships,
  projectMembers,
  sprints,
  statuses,
  users,
} from '../../db/schema.js';
import type { Ctx } from '../context.js';
import { invalid, notFound } from '../errors.js';
import { findIssue, readKey } from '../issue-views.js';
import { can, requirePermission } from '../permissions.js';
import { findParentKey, findProjectKey } from '../names.js';
import { findProject, type FoundProject } from '../projects.js';
import { selectRows, showRow } from '../search.js';
import { teamMinutes } from '../time-access.js';
import { alikeFrom, kinship, readTitles, type Traits } from './alike.js';
import {
  choosePeople,
  choosePoints,
  enough,
  sayTries,
  type Candidate,
  type Finished,
} from './choose.js';
import { readFixes, readMistakes } from './fixes.js';

/*
 * Who could take an issue, which ones are like it, and what went wrong in those. All of it is counted
 * from the project's own history: no model is asked, and nothing leaves the server.
 */

const mostFinished = 5;
const mostOpen = 3;
const mostMistakes = 3;
/** For many issues at once. The rest can be asked for after these have someone. */
const mostAtOnce = 50;
/** What sharing a type, an epic or a label adds when alike titles are put in order. */
const kinshipCounts = 0.05;

type Ticket = Traits & { id: string | null; title: string };

type HistoryRow = {
  id: string;
  title: string;
  done: boolean;
  subtask: boolean;
  /** In seconds, because a date costs far more to read ten thousand times. */
  completed: number | null;
};

/**
 * What the project has, read once for any number of tickets. All its titles are needed, so only what
 * every one of them needs is read here. The rest follows for the few that are alike.
 */
async function readHistory(tx: Tx, project: FoundProject, withSubtasks: boolean) {
  // A subtask's title, such as "Write the tests", says little without its parent.
  const { rows } = await tx.execute<HistoryRow>(sql`
    select i.id, i.title, s.category = 'done' as done, i.type = 'subtask' as subtask,
      extract(epoch from i.completed_at)::float8 as completed
    from issues i join statuses s on s.id = i.status_id
    where i.project_id = ${project.id} and i.archived_at is null and i.type <> 'epic'
      ${withSubtasks ? sql`` : sql`and i.type <> 'subtask'`}`);
  const compare = readTitles(rows);
  return {
    finished: rows.filter((row) => row.done && !row.subtask).length,
    find: async (ticket: Ticket) => {
      const near = compare(ticket.title)
        .filter(({ item, alike }) => alike >= alikeFrom && item.id !== ticket.id)
        .sort((a, b) => b.alike - a.alike || (b.item.completed ?? 0) - (a.item.completed ?? 0));
      const part = (done: boolean) => near.filter(({ item }) => item.done === done).slice(0, 50);
      const some = [...part(true), ...part(false)];
      const traits = await traitsOf(
        tx,
        some.map(({ item }) => item.id),
      );
      const ordered = some
        .map(({ item, alike }) => ({ ...item, alike, traits: traits.get(item.id)! }))
        // An issue isn't a copy of its own subtask, or the other way round.
        .filter(
          ({ id, traits }) =>
            id !== ticket.parentId && (ticket.id === null || traits.parentId !== ticket.id),
        )
        .map(({ id, done, alike, traits }) => ({
          id,
          done,
          alike: alike + kinshipCounts * kinship(ticket, traits),
        }))
        .sort((a, b) => b.alike - a.alike);
      return {
        finished: ordered.filter((one) => one.done).slice(0, mostFinished),
        open: ordered.filter((one) => !one.done).slice(0, mostOpen),
      };
    },
  };
}

/** What puts alike issues in order. */
async function traitsOf(tx: Tx, issueIds: string[]) {
  if (issueIds.length === 0) return new Map<string, Traits>();
  const rows = await tx
    .select({ id: issues.id, type: issues.type, parentId: issues.parentId })
    .from(issues)
    .where(inArray(issues.id, issueIds));
  const named = await labelsOf(tx, issueIds);
  return new Map<string, Traits>(
    rows.map(({ id, ...row }) => [id, { ...row, labels: named.get(id) ?? [] }]),
  );
}

async function labelsOf(tx: Tx, issueIds: string[]) {
  const named = new Map<string, string[]>();
  if (issueIds.length === 0) return named;
  const rows = await tx
    .select({ issueId: issueLabels.issueId, name: sql<string>`lower(${labels.name})` })
    .from(issueLabels)
    .innerJoin(labels, eq(labels.id, issueLabels.labelId))
    .where(inArray(issueLabels.issueId, issueIds));
  for (const { issueId, name } of rows) named.set(issueId, [...(named.get(issueId) ?? []), name]);
  return named;
}

/**
 * Everyone who is active in the project and may change issues, or those of them among some people,
 * with the points they have open.
 */
async function readCandidates(
  tx: Tx,
  project: FoundProject,
  among?: string[],
): Promise<Candidate[]> {
  const rows = await tx
    .select({
      id: users.id,
      name: users.name,
      role: projectMembers.role,
      workspaceRole: memberships.role,
      openPoints: sql<number>`(
        select coalesce(sum(i.points), 0)::int from issues i join statuses s on s.id = i.status_id
        where i.project_id = ${project.id} and i.assignee_id = ${users}.id
          and i.archived_at is null and s.category <> 'done')`,
    })
    .from(projectMembers)
    .innerJoin(
      memberships,
      and(eq(memberships.userId, projectMembers.userId), isNull(memberships.deactivatedAt)),
    )
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(
      and(
        eq(projectMembers.projectId, project.id),
        among ? inArray(projectMembers.userId, among) : undefined,
      ),
    )
    .orderBy(asc(sql`lower(${users.name})`), asc(users.id));
  return rows
    .filter(({ role, workspaceRole }) =>
      can({ workspaceRole }, 'issue.write', { role, timeSharedFrom: null }),
    )
    .map(({ id, name, openPoints }) => ({ id, name, openPoints }));
}

type Alike = Awaited<ReturnType<Awaited<ReturnType<typeof readHistory>>['find']>>;

/** What each finished issue tells, and what people wrote when it went wrong. */
async function describeFinished(tx: Tx, ctx: Ctx, project: FoundProject, found: Alike['finished']) {
  const ids = found.map((one) => one.id);
  if (ids.length === 0) return [];
  const rows = await tx
    .select({
      id: issues.id,
      number: issues.number,
      type: issues.type,
      title: issues.title,
      points: issues.points,
      estimateMinutes: issues.estimateMinutes,
      assigneeId: issues.assigneeId,
    })
    .from(issues)
    .where(inArray(issues.id, ids));
  const histories = await readFixes(tx, project.id, ids);
  const mistakes = await readMistakes(tx, histories);
  const minutes = await teamMinutes(tx, ctx, project, ids);
  return found.map(({ id, alike }) => {
    const { number, ...row } = rows.find((one) => one.id === id)!;
    const { fixes, merged } = histories.get(id)!;
    return {
      ...row,
      alike,
      key: `${project.key}-${number}`,
      fixes: fixes.map((fix) => fix.reason),
      merged,
      minutes: minutes.get(id) ?? null,
      mistakes: mistakes.get(id) ?? [],
    } satisfies Finished & Record<string, unknown>;
  });
}

export async function suggest(ctx: Ctx, key: string, input: z.infer<typeof suggestionsBody>) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    requirePermission(ctx, 'suggestion.view', project);
    return suggestIn(tx, ctx, project, await readTicket(tx, ctx, project, input));
  });
}

type NamedTicket = {
  issue?: string | undefined;
  project?: string | undefined;
  title?: string | undefined;
  type: Exclude<IssueType, 'epic'>;
  epic?: string | undefined;
  labels?: string[] | undefined;
};

/** For Claude: an issue by its key, or one that isn't written yet, with names instead of ids. */
export async function suggestNamed(
  ctx: Ctx,
  { issue, title, type, labels, ...named }: NamedTicket,
) {
  return withWorkspace(ctx, async (tx) => {
    const key = issue ? readKey(issue)?.project : named.project;
    if (issue && !key) throw notFound('This issue');
    if (!key || !(issue ?? title)) {
      throw invalid({ issue: 'Give the key of an issue, or a project and a title.' });
    }
    const project = await findProject(tx, ctx, issue ? key : await findProjectKey(tx, ctx, key), {
      ...(issue ? { what: 'This issue' } : {}),
    });
    requirePermission(ctx, 'suggestion.view', project);
    const parent = named.epic
      ? await findParentKey(tx, project, 'epic', named.epic, 'epic')
      : undefined;
    const ticket = issue ? { issue } : { title: title!, type, parent, labels };
    return suggestIn(tx, ctx, project, await readTicket(tx, ctx, project, ticket));
  });
}

/** One that exists, or one that is being written. */
async function readTicket(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  input: z.infer<typeof suggestionsBody>,
): Promise<Ticket> {
  if ('issue' in input) {
    const { issue } = await findIssue(tx, ctx, input.issue);
    if (issue.projectId !== project.id) throw notFound('This issue');
    const named = await labelsOf(tx, [issue.id]);
    return { ...issue, labels: named.get(issue.id) ?? [] };
  }
  const wanted = input.parent ? readKey(input.parent) : undefined;
  // A parent that isn't there is refused when the issue is created. Here it only says less.
  const [parent] =
    wanted?.project === project.key
      ? await tx
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.projectId, project.id), eq(issues.number, wanted.number)))
      : [];
  return {
    id: null,
    title: input.title,
    type: input.type,
    parentId: parent?.id ?? null,
    labels: (input.labels ?? []).map((label) => label.toLowerCase()),
  };
}

export async function suggestIn(tx: Tx, ctx: Ctx, project: FoundProject, ticket: Ticket) {
  const history = await readHistory(tx, project, ticket.type === 'subtask');
  const found = ticket.type === 'epic' ? { finished: [], open: [] } : await history.find(ticket);
  const finished = await describeFinished(tx, ctx, project, found.finished);
  const doers = [...new Set(finished.flatMap((issue) => issue.assigneeId ?? []))];
  const openIds = found.open.map((one) => one.id);
  const open =
    openIds.length === 0
      ? []
      : await selectRows(tx)
          .where(inArray(issues.id, openIds))
          .orderBy(sql`array_position(${sql.param(openIds)}::uuid[], ${issues.id})`);
  return {
    /** Finished issues in the project, for "Little to go on". */
    finished: history.finished,
    little: finished.length < enough,
    ...choosePeople(finished, doers.length > 0 ? await readCandidates(tx, project, doers) : []),
    alike: finished.map(({ key, type, title, fixes, minutes, points }) => ({
      key,
      type,
      title,
      tries: sayTries(fixes.length),
      fixed: fixes.length,
      minutes,
      points,
    })),
    open: open.map(showRow).map(({ key, type, title, status, assignee }) => ({
      key,
      type,
      title,
      status,
      assignee,
    })),
    points: choosePoints(finished),
    mistakes: finished
      .flatMap(({ key, title, mistakes }) =>
        mistakes.map((mistake) => ({ issue: { key, title }, ...mistake })),
      )
      .slice(0, mostMistakes),
  };
}

/** Everyone who could take something, and a suggestion for each open issue in a list that nobody has. */
export async function suggestForList(
  ctx: Ctx,
  key: string,
  { sprintId }: z.infer<typeof backlogSuggestionsBody>,
) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    requirePermission(ctx, 'suggestion.view', project);
    if (sprintId !== null) {
      const [sprint] = await tx
        .select({ id: sprints.id })
        .from(sprints)
        .where(
          and(
            eq(sprints.id, sprintId),
            eq(sprints.projectId, project.id),
            ne(sprints.state, 'completed'),
          ),
        );
      if (!sprint) throw notFound('This sprint');
    }
    const without = and(
      eq(issues.projectId, project.id),
      isNull(issues.archivedAt),
      isNull(issues.assigneeId),
      notInArray(issues.type, ['epic', 'subtask']),
      ne(statuses.category, 'done'),
      sprintId === null ? isNull(issues.sprintId) : eq(issues.sprintId, sprintId),
    );
    const [counted] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(issues)
      .innerJoin(statuses, eq(statuses.id, issues.statusId))
      .where(without);
    const waiting = await tx
      .select({
        id: issues.id,
        title: issues.title,
        type: issues.type,
        parentId: issues.parentId,
        points: issues.points,
      })
      .from(issues)
      .innerJoin(statuses, eq(statuses.id, issues.statusId))
      .where(without)
      .orderBy(asc(issues.rank))
      .limit(mostAtOnce);
    const ids = waiting.map((row) => row.id);
    const shown =
      ids.length === 0
        ? []
        : (await selectRows(tx).where(inArray(issues.id, ids)).orderBy(asc(issues.rank))).map(
            showRow,
          );
    const people = await readCandidates(tx, project);
    const history = await readHistory(tx, project, false);
    const named = await labelsOf(tx, ids);

    const found: Alike['finished'][] = [];
    for (const row of waiting) {
      found.push((await history.find({ ...row, labels: named.get(row.id) ?? [] })).finished);
    }
    // One finished issue can be like several, so each is read once.
    const all = new Map(found.flat().map((one) => [one.id, one]));
    const described = await describeFinished(tx, ctx, project, [...all.values()]);
    // As if each suggestion were followed, so that one person doesn't get everything.
    const load = new Map(people.map((person) => [person.id, person.openPoints]));
    const suggested = waiting.map(({ points }, index) => {
      const finished = found[index]!.map((one) => ({
        ...described.find((other) => other.id === one.id)!,
        alike: one.alike,
      }));
      const now = people.map((person) => ({ ...person, openPoints: load.get(person.id)! }));
      const { person } = choosePeople(finished, now);
      if (person) load.set(person.id, load.get(person.id)! + (points ?? 0));
      return {
        ...shown[index]!,
        suggested: person && { id: person.id, name: person.name, reason: person.short },
        little: finished.length < enough,
      };
    });
    return { total: counted!.total, people, issues: suggested };
  });
}
