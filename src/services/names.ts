import { and, asc, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../db/client.js';
import {
  issues,
  labels,
  memberships,
  projectMembers,
  projects,
  sprints,
  statuses,
  users,
  workspaces,
} from '../db/schema.js';
import type { Ctx } from './context.js';
import { AppError, invalid } from './errors.js';
import { can } from './permissions.js';

/*
 * Turns what people say into rows: "MED", "in review", "Arif", "me". Claude uses these, so each error
 * says what would have worked. When a name fits two things the error lists both, and nothing is guessed.
 */

const same = (text: string) =>
  text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim();

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Long lists are cut, so an error stays short. */
const list = (items: string[]) =>
  items.length > 30
    ? `${items.slice(0, 30).join(', ')} and ${items.length - 30} more`
    : items.join(', ');

/** The projects this person can open. */
export const visibleProjects = (tx: Tx, ctx: Ctx) =>
  tx
    .select({
      id: projects.id,
      key: projects.key,
      name: projects.name,
      archivedAt: projects.archivedAt,
      role: projectMembers.role,
      timeSharedFrom: projects.timeSharedFrom,
      timesheetApproval: projects.timesheetApproval,
    })
    .from(projects)
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, ctx.userId)),
    )
    .where(can(ctx, 'project.view_all') ? undefined : isNotNull(projectMembers.id))
    .orderBy(asc(projects.key));

/** A project's key from its key or name. */
export async function findProjectKey(tx: Tx, ctx: Ctx, text: string) {
  const all = await visibleProjects(tx, ctx);
  const byKey = all.find((project) => project.key === text.trim().toUpperCase());
  if (byKey) return byKey.key;
  const byName = all.filter((project) => same(project.name) === same(text));
  if (byName.length === 1) return byName[0]!.key;
  const show = (some: typeof all) => list(some.map((p) => `${p.key} (${p.name})`));
  if (byName.length > 1) {
    throw invalid({
      project: `"${text}" fits more than one project: ${show(byName)}. Use the key.`,
    });
  }
  const open = all.filter((project) => !project.archivedAt);
  // 404, the same as any address of a project that the person can't know exists.
  throw new AppError(
    404,
    'not_found',
    `Project "${text}" doesn't exist, or you don't have access to it. ${
      open.length > 0 ? `Projects you can open: ${show(open)}.` : 'You are not in any project yet.'
    }`,
  );
}

/** A status in one project, or every status with that name when no project is given. */
export async function findStatuses(
  tx: Tx,
  project: { id: string; key: string } | null,
  text: string,
  visible?: string[],
) {
  const rows = await tx
    .select({ id: statuses.id, name: statuses.name, projectId: statuses.projectId })
    .from(statuses)
    .where(project ? eq(statuses.projectId, project.id) : undefined)
    .orderBy(asc(statuses.position));
  const allowed = visible ? rows.filter((row) => visible.includes(row.projectId)) : rows;
  const found = allowed.filter((row) => same(row.name) === same(text));
  if (found.length === 0) {
    const names = list([...new Set(allowed.map((row) => row.name))]);
    throw invalid({
      status: `"${text}" is not a status${project ? ` in ${project.key}` : ''}. Use one of: ${names}.`,
    });
  }
  return found;
}

/**
 * Someone in the workspace, or in one project. Accepts "me", an email address, a full name, or part
 * of a name when it fits one person.
 */
export async function findPerson(
  tx: Tx,
  ctx: Ctx,
  field: string,
  text: string,
  options: { project?: { id: string; key: string }; includeFormer?: boolean } = {},
) {
  const { project, includeFormer } = options;
  const all = await tx
    .select({ id: users.id, name: users.name, email: users.email })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .leftJoin(
      projectMembers,
      and(
        eq(projectMembers.userId, memberships.userId),
        project ? eq(projectMembers.projectId, project.id) : sql`false`,
      ),
    )
    .where(
      and(
        includeFormer ? undefined : isNull(memberships.deactivatedAt),
        project ? isNotNull(projectMembers.id) : undefined,
      ),
    )
    .orderBy(asc(sql`lower(${users.name})`), asc(users.id));
  const wanted = same(text);
  const where = project ? project.key : 'this workspace';
  const pick = (test: (person: (typeof all)[number]) => boolean) => all.filter(test);

  if (wanted === 'me') {
    const me = all.find((person) => person.id === ctx.userId);
    if (me) return me;
    throw invalid({ [field]: `You are not a member of ${where}.` });
  }
  let found = pick(
    (person) => person.id === text.trim() || person.email === text.trim().toLowerCase(),
  );
  if (found.length === 0) found = pick((person) => same(person.name) === wanted);
  if (found.length === 0 && wanted && !uuid.test(text.trim())) {
    found = pick((person) => ` ${same(person.name)} `.includes(` ${wanted} `));
  }
  if (found.length === 1) return found[0]!;
  // Only admins may see addresses. Anyone else can tell two people with one name apart by id.
  const show = (person: (typeof all)[number]) =>
    `${person.name} (${can(ctx, 'people.manage') ? person.email : person.id})`;
  if (found.length > 1) {
    throw invalid({
      [field]: `"${text}" fits more than one person: ${list(found.map(show))}. Use the part in brackets.`,
    });
  }
  throw invalid({
    [field]: `"${text}" is not in ${where}. Use one of: ${list(all.map((person) => person.name))}.`,
  });
}

/** An issue that others belong to, by key or title. Subtasks can't hold anything, so they don't fit. */
export async function findParentKey(
  tx: Tx,
  project: { id: string; key: string },
  field: string,
  text: string,
  types?: 'epic',
) {
  if (/^[a-z][a-z0-9]{1,9}-\d+$/i.test(text.trim())) return text.trim().toUpperCase();
  const rows = await tx
    .select({ number: issues.number, title: issues.title, type: issues.type })
    .from(issues)
    .where(
      and(
        eq(issues.projectId, project.id),
        types ? eq(issues.type, types) : ne(issues.type, 'subtask'),
        isNull(issues.archivedAt),
      ),
    )
    .orderBy(asc(issues.number));
  const found = rows.filter((row) => same(row.title) === same(text));
  const show = (some: typeof rows) =>
    list(some.map((row) => `${project.key}-${row.number} (${row.title})`));
  if (found.length === 1) return `${project.key}-${found[0]!.number}`;
  if (found.length > 1) {
    throw invalid({ [field]: `"${text}" fits more than one issue: ${show(found)}. Use the key.` });
  }
  const epics = rows.filter((row) => row.type === 'epic');
  throw invalid({
    [field]: `No issue in ${project.key} is called "${text}". ${
      epics.length > 0 ? `Its epics: ${show(epics)}.` : `${project.key} has no epics yet.`
    }`,
  });
}

export async function findLabel(tx: Tx, project: { id: string; key: string } | null, text: string) {
  const rows = await tx
    .select({ name: labels.name })
    .from(labels)
    .where(project ? eq(labels.projectId, project.id) : undefined)
    .orderBy(asc(sql`lower(${labels.name})`));
  if (rows.some((row) => same(row.name) === same(text))) {
    return rows.filter((row) => same(row.name) === same(text)).map((row) => row.name);
  }
  if (!project) return [text];
  throw invalid({
    label:
      rows.length > 0
        ? `"${text}" is not a label in ${project.key}. Its labels: ${list(rows.map((row) => row.name))}.`
        : `${project.key} has no labels yet.`,
  });
}

/**
 * A sprint in one project, or every sprint with that name when no project is given. "current" is the
 * active one. Names are unique in a project, so with a project there is one result.
 */
export async function findSprints(
  tx: Tx,
  project: { id: string; key: string } | null,
  field: string,
  text: string,
  visible?: string[],
) {
  const rows = await tx
    .select({
      id: sprints.id,
      name: sprints.name,
      state: sprints.state,
      projectId: sprints.projectId,
    })
    .from(sprints)
    .where(project ? eq(sprints.projectId, project.id) : undefined)
    .orderBy(desc(sprints.createdAt));
  const allowed = visible ? rows.filter((row) => visible.includes(row.projectId)) : rows;
  const active = allowed.filter((row) => row.state === 'active');
  const current = same(text) === 'current';
  const found = current
    ? active
    : allowed.filter((row) => row.id === text.trim() || same(row.name) === same(text));
  if (found.length > 0 || (current && !project)) return found;
  const where = project ? project.key : 'the projects you can open';
  const open = allowed.filter((row) => row.state !== 'completed');
  const names = list([...new Set(open.map((row) => row.name))]);
  throw invalid({
    [field]: `${current ? `No sprint is active in ${where}.` : `"${text}" is not a sprint in ${where}.`} ${
      names ? `Active and planned sprints: ${names}.` : 'There are no active or planned sprints.'
    }`,
  });
}

/** A moment from "today", "yesterday", a date, or a date with a time and zone. Days follow the workspace. */
export async function findMoment(tx: Tx, field: string, text: string) {
  const wanted = text.trim().toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}t.+(z|[+-]\d{2}:?\d{2})$/.test(wanted)) {
    const at = new Date(text.trim());
    if (!Number.isNaN(at.getTime())) return at;
  }
  const isDate = z.iso.date().safeParse(wanted).success;
  if (!isDate && wanted !== 'today' && wanted !== 'yesterday') {
    throw invalid({
      [field]: `"${text}" is not a time Kaj understands. Use today, yesterday, a date such as 2026-12-24, or a time such as 2026-12-24T09:00:00Z.`,
    });
  }
  const zone = workspaces.timeZone;
  const today = sql`(now() at time zone ${zone})::date`;
  const day = isDate ? sql`${wanted}::date` : wanted === 'today' ? today : sql`${today} - 1`;
  const [row] = await tx
    .select({ at: sql<string>`((${day})::timestamp at time zone ${zone})` })
    .from(workspaces);
  return new Date(row!.at);
}
