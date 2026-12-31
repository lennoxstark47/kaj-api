import { randomBytes } from 'node:crypto';
import { and, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { importProjectBody } from '../../contract/index.js';
import { database, withWorkspace, type Tx } from '../../db/client.js';
import {
  accessTokens,
  githubInstallations,
  githubRepositories,
  memberships,
  projectImportParts,
  projectImports,
  projectMembers,
  projects,
  pullRequests,
  users,
} from '../../db/schema.js';
import { record } from '../activity.js';
import type { Ctx } from '../context.js';
import { AppError, brokenUniqueRule, conflict, invalid, notFound } from '../errors.js';
import { keyOf } from '../files/attachments.js';
import { sentAs, typeOf } from '../files/kinds.js';
import { partBytes, partsOf } from '../files/shown.js';
import { fileStorage } from '../files/storage.js';
import { repositoryJob } from '../github/kinds.js';
import { addJob, addJobOnce, type Job, type JobKind } from '../jobs.js';
import { can, requirePermission } from '../permissions.js';
import { keyTaken } from '../projects.js';
import { limits } from '../rate-limit.js';
import { hashToken, newToken } from '../secrets.js';
import { mostProjectBytes } from './export.js';
import { NewerFile, openProjectFile, summarise } from './read.js';
import { tableNames, type ProjectFile, type Row, type TableName } from './shape.js';
import { newIds, translate, type NeededToken } from './translate.js';
import { DamagedFile } from './zip.js';

/*
 * A project from a file. The file comes in parts and is read once for the preview. Then a job saves
 * the project in one transaction, so there is all of it or nothing. Nobody gets an email and no rule
 * starts, because nothing of it happens now: it already happened somewhere else.
 */

const lifetimeMs = 24 * 60 * 60 * 1000;
type ImportRow = typeof projectImports.$inferSelect;

/** Only for the admin who began it. */
async function findImport(tx: Tx, ctx: Ctx, id: string, lock = false) {
  requirePermission(ctx, 'project.import');
  const query = tx
    .select()
    .from(projectImports)
    .where(and(eq(projectImports.id, id), eq(projectImports.createdBy, ctx.userId)));
  const [row] = await (lock ? query.for('update') : query);
  if (!row || row.expiresAt <= new Date()) throw notFound('This import');
  return row;
}

async function show(tx: Tx, row: ImportRow) {
  const { summary } = row;
  let preview = null;
  if (summary) {
    const { leadId, filesNotExported, files, people, ...rest } = summary;
    const here = await tx
      .select({
        id: users.id,
        name: users.name,
        placeholder: users.placeholder,
        email: sql<string>`coalesce(${memberships.placeholderEmail}, ${users.email})`,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId));
    const canKeep = fileStorage() !== null;
    preview = {
      ...rest,
      keyTaken: (await tx.$count(projects, eq(projects.key, summary.key))) > 0,
      files: {
        count: canKeep ? files.count : 0,
        bytes: canKeep ? files.bytes : 0,
        leftOut: filesNotExported + (canKeep ? 0 : files.count),
      },
      people: people.map((person) => {
        const same = here.filter((one) => one.email === person.email.toLowerCase());
        const found = same.find((one) => !one.placeholder) ?? same[0];
        return {
          ...person,
          lead: person.id === leadId,
          suggested: found
            ? { id: found.id, name: found.name, placeholder: found.placeholder }
            : null,
        };
      }),
    };
  }
  const [project] = row.projectId
    ? await tx.select({ key: projects.key }).from(projects).where(eq(projects.id, row.projectId))
    : [];
  return {
    id: row.id,
    partBytes,
    parts: partsOf(row.bytes),
    partsReceived: row.partsReceived,
    state: row.state,
    problem: row.problem,
    preview,
    project: project?.key ?? null,
  };
}

export async function startImport(ctx: Ctx, bytes: number) {
  requirePermission(ctx, 'project.import');
  if (bytes > mostProjectBytes) {
    throw new AppError(
      413,
      'too_large',
      `A project file can have ${mostProjectBytes / 1_000_000} MB at most. Export it without its files.`,
    );
  }
  limits.projectMoves.take(ctx.userId);
  return withWorkspace(ctx, async (tx) => {
    // One at a time, because each can be large.
    await tx
      .delete(projectImports)
      .where(and(eq(projectImports.createdBy, ctx.userId), ne(projectImports.state, 'importing')));
    const [row] = await tx
      .insert(projectImports)
      .values({
        workspaceId: ctx.workspaceId,
        createdBy: ctx.userId,
        bytes,
        expiresAt: new Date(Date.now() + lifetimeMs),
      })
      .returning();
    return show(tx, row!);
  });
}

/** Keeps one part. The answer to the last one is the preview. A part can be sent again if its answer was lost. */
export async function receiveImportPart(ctx: Ctx, id: string, part: number, bytes: Uint8Array) {
  const complete = await withWorkspace(ctx, async (tx) => {
    const row = await findImport(tx, ctx, id, true);
    if (row.state !== 'receiving') return false;
    const parts = partsOf(row.bytes);
    if (part > parts) throw notFound('This part');
    if (part > row.partsReceived + 1) {
      throw conflict('part_missing', 'An earlier part of this file is missing. Choose it again.');
    }
    const expected = part < parts ? partBytes : row.bytes - partBytes * (parts - 1);
    if (bytes.length !== expected)
      throw invalid({ bytes: 'The file was cut off. Choose it again.' });
    if (part > row.partsReceived) {
      await tx
        .insert(projectImportParts)
        .values({ workspaceId: ctx.workspaceId, importId: id, part, bytes: Buffer.from(bytes) });
      await tx.update(projectImports).set({ partsReceived: part }).where(eq(projectImports.id, id));
    }
    return part === parts;
  });
  if (!complete) return getImport(ctx, id);

  let result: Partial<typeof projectImports.$inferInsert>;
  try {
    const { file, close } = await openProjectFile(partsOfImport(ctx, id));
    await close();
    result = { state: 'ready', summary: summarise(file) };
  } catch (error) {
    const problem = problemOf(error);
    if (!problem) throw error;
    result = { state: 'failed', problem };
  }
  await withWorkspace(ctx, async (tx) => {
    const row = await findImport(tx, ctx, id, true);
    if (row.state !== 'receiving') return;
    await tx.update(projectImports).set(result).where(eq(projectImports.id, id));
    if (result.state === 'failed') await forgetParts(tx, id);
  });
  return getImport(ctx, id);
}

const forgetParts = (tx: Tx, id: string) =>
  tx.delete(projectImportParts).where(eq(projectImportParts.importId, id));

/** One part at a time, so that a large file is never in memory as a whole. */
async function* partsOfImport(ctx: { workspaceId: string; userId: string | null }, id: string) {
  for (let part = 1; ; part += 1) {
    const [row] = await withWorkspace(ctx, (tx) =>
      tx
        .select({ bytes: projectImportParts.bytes })
        .from(projectImportParts)
        .where(and(eq(projectImportParts.importId, id), eq(projectImportParts.part, part))),
    );
    if (!row) return;
    yield row.bytes;
  }
}

/** What to tell the person, when the file is to blame. */
function problemOf(error: unknown): string | null {
  if (error instanceof NewerFile) {
    return 'This file was made by a newer Kaj. Update this Kaj, then import it again.';
  }
  if (error instanceof DamagedFile) {
    return `${error.message}. Export the project again, then import the new file.`;
  }
  // A value that doesn't fit its column, or breaks a rule of the database.
  const { code = '' } = ((error as { cause?: unknown }).cause ?? error) as { code?: string };
  if (/^(22|23)/.test(code)) {
    return 'The file is damaged: something in it does not fit together. Export the project again, then import the new file.';
  }
  return null;
}

export const getImport = (ctx: Ctx, id: string) =>
  withWorkspace(ctx, async (tx) => show(tx, await findImport(tx, ctx, id)));

export async function discardImport(ctx: Ctx, id: string) {
  await withWorkspace(ctx, async (tx) => {
    const row = await findImport(tx, ctx, id, true);
    if (row.state === 'importing') {
      throw conflict('importing', 'This project is being imported. Wait until it is done.');
    }
    await tx.delete(projectImports).where(eq(projectImports.id, id));
  });
}

const importJob = { name: 'project.import', payload: z.strictObject({ import: z.uuid() }) };

export async function importProject(
  ctx: Ctx,
  id: string,
  input: z.infer<typeof importProjectBody>,
) {
  return withWorkspace(ctx, async (tx) => {
    const row = await findImport(tx, ctx, id, true);
    if (row.state !== 'ready') {
      throw conflict('import_not_ready', 'This file is not ready to import. Choose it again.');
    }
    if ((await tx.$count(projects, eq(projects.key, input.key))) > 0) throw keyTaken(input.key);
    const inFile = new Set(row.summary!.people.map((person) => person.id));
    const chosen = Object.entries(input.people);
    if (chosen.some(([person]) => !inFile.has(person))) {
      throw invalid({ people: 'Someone you chose for is not in this file.' });
    }
    const ids = new Set(chosen.map(([, person]) => person));
    if (ids.size !== chosen.length) {
      throw invalid({ people: 'Two people of the file can’t be the same person here.' });
    }
    if ((await countMembers(tx, [...ids])) !== ids.size) {
      throw invalid({ people: 'Someone you chose is not in this workspace.' });
    }
    const [saved] = await tx
      .update(projectImports)
      .set({ state: 'importing', problem: null, choices: input })
      .where(eq(projectImports.id, id))
      .returning();
    await addJob(tx, ctx.workspaceId, importJob, { import: id });
    return show(tx, saved!);
  });
}

const countMembers = (tx: Tx, ids: string[]) =>
  tx.$count(memberships, sql`${memberships.userId} = any(${sql.param(ids)}::uuid[])`);

// The job

/** About two minutes after the first. */
const lastAttempt = 3;

async function runImport(job: Job, { import: id }: { import: string }) {
  const inside = <T>(fn: (tx: Tx) => Promise<T>) =>
    withWorkspace({ workspaceId: job.workspaceId, userId: null }, fn);
  const [row] = await inside((tx) =>
    tx.select().from(projectImports).where(eq(projectImports.id, id)),
  );
  if (row?.state !== 'importing') return;
  const stored: string[] = [];
  try {
    await save(job, row, stored);
  } catch (error) {
    const taken = brokenUniqueRule(error) === 'projects_workspace_key';
    const problem = taken
      ? keyTaken(row.choices!.key).message
      : error instanceof AppError
        ? error.message
        : (problemOf(error) ??
          (job.attempt >= lastAttempt
            ? 'Something went wrong in Kaj. Try to import it again.'
            : null));
    // Without one, the job is tried again later.
    if (!problem) throw error;
    await inside(async (tx) => {
      const ended = await tx
        .update(projectImports)
        .set({ state: taken ? 'ready' : 'failed', problem })
        .where(and(eq(projectImports.id, id), eq(projectImports.state, 'importing')))
        .returning({ id: projectImports.id });
      if (ended.length > 0 && !taken) await forgetParts(tx, id);
    });
    for (const key of stored) await fileStorage()?.remove(key);
    if (!taken && !(error instanceof AppError) && !problemOf(error)) throw error;
  }
}
export const projectMoveJobs: JobKind<{ import: string }>[] = [{ ...importJob, run: runImport }];

async function save(job: Job, row: ImportRow, stored: string[]) {
  const { file, attached, close } = await openProjectFile(
    partsOfImport({ workspaceId: job.workspaceId, userId: null }, row.id),
  );
  // Storage can't take part in a transaction, so the files come first, under ids that nobody has seen.
  let types: Map<string, string>;
  try {
    types = await storeFiles(job.workspaceId, row.id, file, attached, stored);
  } finally {
    await close();
  }
  file.tables.attachments = file.tables.attachments.filter((one) => types.has(one.id as string));

  await withWorkspace({ workspaceId: job.workspaceId, userId: row.createdBy }, async (tx) => {
    const [now] = await tx
      .select({ state: projectImports.state })
      .from(projectImports)
      .where(eq(projectImports.id, row.id))
      .for('update');
    if (now?.state !== 'importing') return;
    const ctx = await contextOf(tx, job, row.createdBy);
    const project = await saveProject(tx, ctx, row, file, types);
    await tx
      .update(projectImports)
      .set({ state: 'done', projectId: project })
      .where(eq(projectImports.id, row.id));
    await forgetParts(tx, row.id);
  });
}

/** They may have lost the right to do this since they asked. */
async function contextOf(tx: Tx, job: Job, userId: string) {
  const [person] = await tx
    .select({ role: memberships.role, deactivatedAt: memberships.deactivatedAt })
    .from(memberships)
    .where(eq(memberships.userId, userId));
  if (!person || person.deactivatedAt || !can({ workspaceRole: person.role }, 'project.import')) {
    throw new AppError(403, 'forbidden', 'Only an admin can import a project.');
  }
  return { workspaceId: job.workspaceId, userId, accessTokenId: null, requestId: job.id };
}
type Importer = Awaited<ReturnType<typeof contextOf>>;

/** Keeps each file under its new id. The answer says what each really is, by its id in the project file. */
async function storeFiles(
  workspaceId: string,
  importId: string,
  { tables, files_included: included }: ProjectFile,
  attached: AsyncIterable<{ name: string; bytes: Buffer; deflated: boolean }>,
  stored: string[],
) {
  const types = new Map<string, string>();
  const storage = fileStorage();
  if (!storage || !included) return types;
  const newId = newIds(importId);
  const expected = new Map(tables.attachments.map((row) => [`files/${String(row.id)}`, row]));
  for await (const { name, bytes, deflated } of attached) {
    const row = expected.get(name);
    if (!row || deflated || bytes.length !== row.bytes) {
      throw new DamagedFile('an attached file is not what it should be');
    }
    expected.delete(name);
    const called = row.name as string;
    // From its content, as when someone adds it, so that a page can't come in as a picture.
    const type = typeOf(called, bytes);
    if (!type) throw new DamagedFile('an attached file is of a kind that Kaj does not take');
    const key = keyOf({ workspaceId, id: newId(row.id as string) });
    stored.push(key);
    await storage.put(key, bytes, sentAs(called, type));
    types.set(row.id as string, type);
  }
  if (expected.size > 0) throw new DamagedFile('an attached file is missing');
  return types;
}

const atOnce = 1000;

async function insert(tx: Tx, name: TableName, rows: Row[]) {
  if (rows.length === 0) return;
  const columns = sql.raw(
    Object.keys(rows[0]!)
      .map((column) => `"${column}"`)
      .join(', '),
  );
  const table = sql.raw(name);
  for (let start = 0; start < rows.length; start += atOnce) {
    const some = JSON.stringify(rows.slice(start, start + atOnce));
    await tx.execute(
      sql`insert into ${table} (${columns}) select ${columns} from jsonb_populate_recordset(null::${table}, ${some}::jsonb)`,
    );
  }
}

async function saveProject(
  tx: Tx,
  ctx: Importer,
  { id: importId, choices }: ImportRow,
  file: ProjectFile,
  types: Map<string, string>,
) {
  const { workspaceId, userId } = ctx;
  const { name, key, people: chosen } = choices!;
  if ((await countMembers(tx, Object.values(chosen))) !== Object.keys(chosen).length) {
    throw new AppError(409, 'person_gone', 'Someone you chose is not in this workspace any more.');
  }
  const people = new Map(Object.entries(chosen));
  for (const person of file.people) {
    if (people.has(person.id)) continue;
    const { rows } = await tx.execute<{ id: string }>(
      sql`select placeholder_create(${person.name}, ${person.email}) as id`,
    );
    people.set(person.id, rows[0]!.id);
  }

  const known = await findKnown(tx, file);
  const githubId = await importedGithub(tx, ctx, file);
  const { rows, tokens } = translate(file, { importId, workspaceId, key, people, known, githubId });
  await saveTokens(tx, workspaceId, tokens);

  const now = new Date().toISOString();
  const newId = newIds(importId);
  const typeOfNew = new Map([...types].map(([old, type]) => [newId(old), type]));
  const [project] = rows.projects;
  const leadId = await activeOr(tx, project!.lead_id as string, userId);
  const numbers = rows.issues.map((issue) => Number(issue.number));
  Object.assign(project!, {
    key,
    name,
    lead_id: leadId,
    next_issue_number: numbers.reduce(
      (most, number) => Math.max(most, number + 1),
      Number(project!.next_issue_number),
    ),
  });
  for (const rule of rows.automation_rules) Object.assign(rule, { enabled: false, failures: 0 });
  for (const one of rows.attachments) one.type = typeOfNew.get(one.id as string);
  for (const one of rows.github_repositories) {
    Object.assign(one, { github_installation_id: githubId, removed_at: now });
  }
  for (const table of tableNames) await insert(tx, table, rows[table]);

  const projectId = project!.id as string;
  // Someone who can sign in has to be able to run it.
  for (const person of new Set([userId, leadId])) {
    await tx
      .insert(projectMembers)
      .values({ workspaceId, projectId, userId: person, role: 'manager' })
      .onConflictDoUpdate({
        target: [projectMembers.projectId, projectMembers.userId],
        set: { role: 'manager' },
      });
  }
  await readAgain(tx, workspaceId, [...known.values()]);
  await record(tx, ctx, {
    projectId,
    action: 'project.imported',
    newValue: { name, key, issues: rows.issues.length },
  });
  return projectId;
}

async function activeOr(tx: Tx, person: string, otherwise: string) {
  const [row] = await tx
    .select({ deactivatedAt: memberships.deactivatedAt })
    .from(memberships)
    .where(eq(memberships.userId, person));
  return row && !row.deactivatedAt ? person : otherwise;
}

/** Repositories and pull requests that this workspace already knows, by GitHub's own numbers. */
async function findKnown(tx: Tx, { tables }: ProjectFile) {
  const known = new Map<string, string>();
  const byGithubId = new Map(
    tables.github_repositories.map((row) => [Number(row.github_id), row.id]),
  );
  const here = await tx
    .select({ id: githubRepositories.id, githubId: githubRepositories.githubId })
    .from(githubRepositories)
    .where(
      sql`${githubRepositories.githubId} = any(${sql.param([...byGithubId.keys()])}::bigint[])`,
    );
  for (const { id, githubId } of here) known.set(byGithubId.get(githubId) as string, id);
  if (here.length === 0) return known;
  const pulls = await tx
    .select({ id: pullRequests.id, at: pullRequests.repositoryId, number: pullRequests.number })
    .from(pullRequests)
    .where(
      sql`${pullRequests.repositoryId} = any(${sql.param(here.map((one) => one.id))}::uuid[])`,
    );
  const byPlace = new Map(pulls.map((pull) => [`${pull.at}/${pull.number}`, pull.id]));
  for (const pull of tables.pull_requests) {
    const id = byPlace.get(`${known.get(pull.repository_id as string)}/${String(pull.number)}`);
    if (id) known.set(pull.id as string, id);
  }
  return known;
}

/**
 * Pull requests need an account that they came from. This one was never connected here and says so. When
 * the real account is connected, saveInstallation finds its repositories and they are live again.
 */
async function importedGithub(tx: Tx, { workspaceId, userId }: Importer, { tables }: ProjectFile) {
  const needed =
    tables.github_repositories.length > 0 ||
    tables.activity.some((row) => row.github_installation_id === true);
  if (!needed) return null;
  const [there] = await tx
    .select({ id: githubInstallations.id })
    .from(githubInstallations)
    .where(sql`${githubInstallations.installationId} < 0`)
    .limit(1);
  if (there) return there.id;
  const [made] = await tx
    .insert(githubInstallations)
    .values({
      workspaceId,
      // GitHub's are never below 0.
      installationId: -randomBytes(6).readUIntBE(0, 6) - 1,
      accountName: 'Imported',
      accountType: 'Organization',
      connectedBy: userId,
      removedAt: new Date(),
    })
    .returning({ id: githubInstallations.id });
  return made!.id;
}

/** So that history can say "through Claude". They were never given to anyone, and are over. */
async function saveTokens(tx: Tx, workspaceId: string, tokens: NeededToken[]) {
  if (tokens.length === 0) return;
  const over = new Date();
  await tx.insert(accessTokens).values(
    tokens.map(({ id, userId, label }) => ({
      id,
      workspaceId,
      userId,
      name: 'Imported',
      clientLabel: label,
      tokenHash: hashToken(newToken()),
      scopes: ['kaj:read'],
      expiresAt: over,
      revokedAt: over,
    })),
  );
}

/** A repository that is connected here already knows more than the file. */
async function readAgain(tx: Tx, workspaceId: string, ids: string[]) {
  const live = await tx
    .select({ repository: githubRepositories.githubId })
    .from(githubRepositories)
    .where(
      sql`${githubRepositories.id} = any(${sql.param(ids)}::uuid[]) and ${githubRepositories.removedAt} is null`,
    );
  for (const payload of live) await addJobOnce(tx, workspaceId, repositoryJob, payload);
}

/** Files of every workspace, a day after they were chosen. */
export async function forgetOldImports() {
  const { rows } = await database().execute<{ removed: number }>(
    sql`select project_imports_forget() as removed`,
  );
  return rows[0]!.removed;
}
