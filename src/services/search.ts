import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias, type PgSelect } from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import type { IssueType, priority, statusCategory } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import { issues, projects, sprints, statuses, users } from '../db/schema.js';
import { branchName } from './branch-name.js';
import type { Ctx } from './context.js';
import { invalid } from './errors.js';
import { claudeMark, parents, readKey, showMark, sprintOf } from './issue-views.js';
import {
  findLabel,
  findMoment,
  findParentKey,
  findPerson,
  findProjectKey,
  findSprints,
  findStatuses,
  visibleProjects,
} from './names.js';
import { findProject } from './projects.js';

export type IssueSort = 'relevance' | 'board' | 'updated' | 'created' | 'priority' | 'due';

/** Names as people say them, not ids. */
export type IssueSearch = {
  query?: string | undefined;
  project?: string | undefined;
  status?: string[] | undefined;
  statusCategory?: z.infer<typeof statusCategory>[] | undefined;
  /** Any of these. "none" finds issues nobody is assigned to. */
  assignee?: string[] | undefined;
  type?: IssueType[] | undefined;
  priority?: z.infer<typeof priority>[] | undefined;
  epic?: string[] | undefined;
  /** Any of these. "current" is the active sprint and "backlog" is no sprint. */
  sprint?: string[] | undefined;
  label?: string | undefined;
  updatedSince?: string | undefined;
  includeArchived?: boolean | undefined;
  sort?: IssueSort | undefined;
  limit: number;
  cursor?: string | undefined;
  countPeople?: boolean | undefined;
};

const assignees = alias(users, 'assignees');

const columns = {
  number: issues.number,
  projectKey: projects.key,
  type: issues.type,
  title: issues.title,
  status: { id: statuses.id, name: statuses.name, category: statuses.category },
  priority: issues.priority,
  assignee: { id: assignees.id, name: assignees.name },
  points: issues.points,
  dueOn: issues.dueOn,
  parent: { number: parents.number, title: parents.title, type: parents.type },
  sprint: { id: sprints.id, name: sprints.name },
  version: issues.version,
  archivedAt: issues.archivedAt,
  updatedAt: issues.updatedAt,
  claude: claudeMark,
};

/** What a list of issues shows. */
export const selectRows = (tx: Tx) =>
  tx
    .select(columns)
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .innerJoin(statuses, eq(statuses.id, issues.statusId))
    .leftJoin(assignees, eq(assignees.id, issues.assigneeId))
    .leftJoin(parents, eq(parents.id, issues.parentId))
    .leftJoin(sprints, sql`${sprints.id} = ${sprintOf}`)
    .$dynamic();

type Row = Awaited<ReturnType<typeof selectRows>>[number];
export const showRow = ({
  number,
  projectKey,
  parent,
  archivedAt,
  updatedAt,
  claude,
  ...row
}: Row) => ({
  key: `${projectKey}-${number}`,
  branch: branchName(`${projectKey}-${number}`, row.title),
  ...row,
  parent: parent && { ...parent, key: `${projectKey}-${parent.number}` },
  archived: archivedAt !== null,
  updatedAt: updatedAt.toISOString(),
  claude: showMark(claude),
});
export type IssueRowView = ReturnType<typeof showRow>;

/** These issues, in this order. For the answer to a change, so access was already checked. */
export async function shortIssues(tx: Tx, ids: string[]) {
  const rows = await selectRows(tx)
    .where(inArray(issues.id, ids))
    .orderBy(sql`array_position(${sql.param(ids)}::uuid[], ${issues.id})`);
  return rows.map(showRow);
}

const contains = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

const fullKey = sql`${projects.key} || '-' || ${issues.number}`;

/** Full text, or every word somewhere in the issue, or a title that is spelled nearly the same. */
function matches(text: string) {
  const words = text.split(/\s+/).slice(0, 12);
  const everyWord = words.map(
    (word) =>
      sql`(${issues.title} ilike ${contains(word)} or ${issues.description} ilike ${contains(word)})`,
  );
  // A whole key, or the start of one while it is being typed.
  const key = /^[a-z][a-z0-9]{1,9}-\d*$/i.test(text) ? `${text}%` : undefined;
  return sql`(issues.search @@ websearch_to_tsquery('simple', ${text})
    or (${sql.join(everyWord, sql` and `)})
    or word_similarity(${text}, ${issues.title}) >= 0.6
    ${key ? sql`or ${fullKey} ilike ${key}` : sql``})`;
}

const priorityOrder = sql`array_position(array['urgent', 'high', 'medium', 'low'], ${issues.priority})`;

function order(sort: IssueSort, text: string | undefined): SQL[] {
  const last = [asc(projects.key), asc(issues.number)];
  switch (sort) {
    case 'relevance':
      if (!text) return order('updated', text);
      return [
        sql`(ts_rank(issues.search, websearch_to_tsquery('simple', ${text}))
          + word_similarity(${text}, ${issues.title})
          + case when ${issues.title} ilike ${contains(text)} then 1 else 0 end
          + case when ${fullKey} ilike ${text} then 9 else 0 end) desc`,
        ...last,
      ];
    case 'board':
      return [asc(projects.key), asc(issues.rank)];
    case 'updated':
      return [desc(issues.updatedAt), ...last];
    case 'created':
      return [desc(issues.createdAt), ...last];
    case 'priority':
      return [asc(priorityOrder), ...last];
    case 'due':
      return [sql`${issues.dueOn} asc nulls last`, ...last];
  }
}

const readCursor = (cursor: string | undefined) => {
  if (cursor === undefined) return 0;
  const offset = /^after-(\d{1,7})$/.exec(cursor)?.[1];
  if (!offset) throw invalid({ cursor: 'Use the next_cursor from the last answer, unchanged.' });
  return Number(offset);
};

/** Finds issues in every project this person can open. Epics and subtasks only when asked for. */
export async function searchIssues(ctx: Ctx, input: IssueSearch) {
  const offset = readCursor(input.cursor);
  const text = input.query?.trim() || undefined;
  return withWorkspace(ctx, async (tx) => {
    const visible = await visibleProjects(tx, ctx);
    const project = input.project
      ? await findProject(tx, ctx, await findProjectKey(tx, ctx, input.project))
      : null;
    const inside = project
      ? [project.id]
      : visible.filter((p) => input.includeArchived || !p.archivedAt).map((p) => p.id);

    const where: (SQL | undefined)[] = [
      inArray(issues.projectId, inside),
      input.includeArchived ? undefined : isNull(issues.archivedAt),
      text ? matches(text) : undefined,
    ];
    if (input.status) {
      const found = [];
      for (const name of input.status) {
        found.push(...(await findStatuses(tx, project, name, inside)));
      }
      where.push(
        inArray(
          issues.statusId,
          found.map((status) => status.id),
        ),
      );
    }
    if (input.statusCategory) where.push(inArray(statuses.category, input.statusCategory));
    if (input.priority) where.push(inArray(issues.priority, input.priority));
    if (input.epic) {
      const wanted: SQL[] = [];
      for (const epic of input.epic) {
        if (!project && !readKey(epic)) {
          throw invalid({ epic: 'Give the project too, or use the key of the epic.' });
        }
        const key = readKey(
          project ? await findParentKey(tx, project, 'epic', epic, 'epic') : epic,
        )!;
        wanted.push(sql`(${parents.number} = ${key.number} and ${projects.key} = ${key.project})`);
      }
      where.push(or(...wanted));
    }
    if (input.sprint) {
      const wanted: SQL[] = [];
      for (const text of input.sprint) {
        if (text.trim().toLowerCase() === 'backlog') wanted.push(sql`${sprintOf} is null`);
        else {
          const found = await findSprints(tx, project, 'sprint', text, inside);
          for (const { id } of found) wanted.push(sql`${sprintOf} = ${id}`);
        }
      }
      where.push(wanted.length > 0 ? or(...wanted) : sql`false`);
    }
    if (input.label) {
      const names = await findLabel(tx, project, input.label);
      where.push(sql`exists (select 1 from issue_labels il join labels l on l.id = il.label_id
        where il.issue_id = ${issues.id} and lower(l.name) in (${sql.join(
          names.map((name) => sql`lower(${name})`),
          sql`, `,
        )}))`);
    }
    if (input.updatedSince) {
      const since = await findMoment(tx, 'updated_since', input.updatedSince);
      where.push(gte(issues.updatedAt, since));
    }

    // Kept apart, because the counts beside each person leave out this filter.
    const assigned: SQL[] = [];
    for (const text of input.assignee ?? []) {
      assigned.push(
        text.trim().toLowerCase() === 'none'
          ? isNull(issues.assigneeId)
          : eq(
              issues.assigneeId,
              // Without "project": someone may still be assigned after leaving it.
              (await findPerson(tx, ctx, 'assignee', text, { includeFormer: true })).id,
            ),
      );
    }

    // One issue asked for by its key is shown whatever its type.
    const byKey = text !== undefined && readKey(text) !== undefined;
    const typed = input.type
      ? inArray(issues.type, input.type)
      : byKey
        ? undefined
        : notInArray(issues.type, ['epic', 'subtask']);
    if (inside.length === 0) return { issues: [], total: 0, next: null, people: [] };
    const everyone = and(...where, typed);
    const matching = and(everyone, or(...assigned));
    const rows = await selectRows(tx)
      .where(matching)
      .orderBy(...order(input.sort ?? 'relevance', text))
      .limit(input.limit)
      .offset(offset);
    const joined = <T extends PgSelect>(query: T) =>
      query
        .innerJoin(projects, eq(projects.id, issues.projectId))
        .innerJoin(statuses, eq(statuses.id, issues.statusId))
        .leftJoin(parents, eq(parents.id, issues.parentId));
    const count = sql<number>`count(*)::int`;
    const [counted] = await joined(tx.select({ total: count }).from(issues).$dynamic()).where(
      matching,
    );
    const people = input.countPeople
      ? await joined(tx.select({ id: issues.assigneeId, issues: count }).from(issues).$dynamic())
          .where(everyone)
          .groupBy(issues.assigneeId)
      : [];
    const end = offset + rows.length;
    return {
      issues: rows.map(showRow),
      total: counted!.total,
      next: end < counted!.total ? `after-${end}` : null,
      /** How many match for each person, whoever is chosen. An empty id is nobody. */
      people,
    };
  });
}

/** How many issues are in each status. Leaves out epics, subtasks and archived issues. */
export async function countByStatus(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    return tx
      .select({
        name: statuses.name,
        category: statuses.category,
        issues: sql<number>`count(${issues.id})::int`,
      })
      .from(statuses)
      .leftJoin(
        issues,
        and(
          eq(issues.statusId, statuses.id),
          isNull(issues.archivedAt),
          notInArray(issues.type, ['epic', 'subtask']),
        ),
      )
      .where(eq(statuses.projectId, project.id))
      .groupBy(statuses.id)
      .orderBy(asc(statuses.position));
  });
}
