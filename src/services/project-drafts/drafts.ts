import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  createDraftedBody,
  createdProject,
  documentUpload,
  draftChoices,
  draftProjectBody,
  projectDraft,
  projectDraftSummary,
  readFile,
} from '../../contract/index.js';
import { database, withWorkspace, type Tx } from '../../db/client.js';
import { projectDrafts, projects } from '../../db/schema.js';
import { askModel } from '../ai/ask.js';
import { aiIsOn } from '../ai/settings.js';
import type { Ctx } from '../context.js';
import { forget, heldBy, hold } from '../documents/held.js';
import { mostBytes, mostPages, readDocument, type Document } from '../documents/reading.js';
import { AppError, conflict, invalid, notFound } from '../errors.js';
import { createIn as createIssueIn } from '../issues.js';
import { can, requirePermission } from '../permissions.js';
import { createProjectIn, keyTaken, sayKeyTaken } from '../projects.js';
import { limits } from '../rate-limit.js';
import { createIn as createSprintIn } from '../sprints.js';
import { composeDraft, dayInWords, type Ask, type Progress } from './compose.js';
import { descriptionOf } from './describe.js';
import type { Drafted } from './tickets.js';
import { saveWorkflowParts } from './workflow-parts.js';

/*
 * A project from documents: read the files, draft the project, and create what the person kept. A
 * draft belongs to whoever made it. For everyone else, also for admins, it doesn't exist.
 *
 * The draft is written in this process and not by a job: its text is only in memory, and a job could
 * neither hold it nor be repeated without it.
 */

/** Not an error that a person sees: they discarded the draft while it was being written. */
class Stopped extends Error {}

type Row = typeof projectDrafts.$inferSelect;
type Choices = z.infer<typeof draftChoices>;

const what = 'This draft';
const days = sql`now() + interval '7 days'`;
const restarted = 'Kaj was restarted while it read your documents. Choose them again.';

/** Drafts that are being written now, by their id. Enough for one server process. */
const running = new Map<string, { owner: string; progress: Progress | null; stopped: boolean }>();
const ownerOf = (ctx: Ctx) => `${ctx.workspaceId} ${ctx.userId}`;

/** Told about what nobody expected. The server writes it to its log, without any text. */
let report: (error: unknown) => void = () => undefined;
export const onDraftProblem = (tell: typeof report) => void (report = tell);

/** Reads a file and keeps its text in memory for an hour. The file itself is gone when this returns. */
export async function readUpload(
  ctx: Ctx,
  { name, bytes }: z.infer<typeof documentUpload>,
): Promise<z.infer<typeof readFile>> {
  requirePermission(ctx, 'project.create');
  limits.documents.take(ctx.userId);
  const document = await readDocument(name, bytes);
  const id = hold(ctx, document);
  return { id, name, pages: document.pages, withoutText: document.empty };
}

export async function forgetUpload(ctx: Ctx, id: string) {
  requirePermission(ctx, 'project.create');
  if (!heldBy(ctx, id)) throw notFound('This file');
  forget(id);
  return Promise.resolve();
}

function describe(row: Row): z.input<typeof projectDraft> {
  return {
    id: row.id,
    name: row.name,
    key: row.key,
    state: row.state,
    problem: row.problem,
    progress: row.state === 'reading' ? (running.get(row.id)?.progress ?? null) : null,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    draft: row.draft,
    choices: row.choices,
  };
}

const mine = (ctx: Ctx) =>
  and(eq(projectDrafts.createdBy, ctx.userId), gt(projectDrafts.expiresAt, sql`now()`));

async function find(tx: Tx, ctx: Ctx, id: string, lock = false): Promise<Row> {
  // Asked before reading: a draft leaves `running` only after its end is saved, so one that was gone
  // already can't still say "reading" unless Kaj was restarted. Asked after reading, a draft that
  // ended in between would look restarted, and its end would be overwritten.
  const wasRunning = running.has(id);
  const query = tx
    .select()
    .from(projectDrafts)
    .where(and(mine(ctx), eq(projectDrafts.id, id)));
  const [row] = await (lock ? query.for('update') : query);
  if (!row) throw notFound(what);
  if (row.state !== 'reading' || wasRunning || running.has(row.id)) return row;
  // Whoever was writing it is gone, and so is the text.
  const [failed] = await tx
    .update(projectDrafts)
    .set({ state: 'failed', problem: restarted })
    .where(and(eq(projectDrafts.id, id), eq(projectDrafts.state, 'reading')))
    .returning();
  return failed ?? find(tx, ctx, id, lock);
}

export async function startDraft(ctx: Ctx, body: z.infer<typeof draftProjectBody>) {
  requirePermission(ctx, 'project.create');
  const { name, key, files, ...options } = body;
  const ids = [...new Set(files)];
  const documents = ids.map((id) => heldBy(ctx, id));
  if (!documents.every((one): one is Document => one !== null)) {
    throw conflict(
      'files_gone',
      'Kaj keeps what it read for an hour, and that is over. Choose the files again.',
    );
  }
  const sum = (of: (one: Document) => number) => documents.reduce((all, one) => all + of(one), 0);
  if (sum(({ pages }) => pages) > mostPages) {
    throw invalid({
      files: `These files have more than ${mostPages} pages in all. Leave some out.`,
    });
  }
  if (sum(({ bytes }) => bytes) > mostBytes) {
    throw invalid({ files: 'These files have more than 10 MB in all. Leave some out.' });
  }
  if ([...running.values()].some(({ owner }) => owner === ownerOf(ctx))) {
    throw conflict(
      'already_reading',
      'Kaj is still reading your last documents. Wait for that draft.',
    );
  }
  limits.projectDrafts.take(ctx.userId);

  // Known before it is saved, so that a second press at the same moment finds it.
  const id = randomUUID();
  running.set(id, { owner: ownerOf(ctx), progress: null, stopped: false });
  const { row, ai } = await withWorkspace(ctx, async (tx) => {
    const [taken] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.key, key));
    if (taken) throw keyTaken(key);
    // Whoever creates a project manages it, so that is the role that counts for spending on it.
    const mayAsk = can(ctx, 'ai.use', { role: 'manager', timeSharedFrom: null });
    const [row] = await tx
      .insert(projectDrafts)
      .values({
        id,
        workspaceId: ctx.workspaceId,
        createdBy: ctx.userId,
        name,
        key,
        expiresAt: days,
      })
      .returning();
    return { row: row!, ai: mayAsk && (await aiIsOn(tx)) };
  }).catch((error: unknown) => {
    running.delete(id);
    throw error;
  });
  void write(ctx, id, documents, options, ai).then((over) => {
    if (over) ids.forEach(forget);
  }, report);
  return describe(row);
}

/** Without halves of characters and signs that PostgreSQL can't keep, or one would lose the whole draft. */
const storable = (draft: Drafted) =>
  JSON.parse(JSON.stringify(draft), (_name, value: unknown) =>
    typeof value === 'string' ? value.replace(/\p{Cs}|\0/gu, '') : value,
  ) as Drafted;

/**
 * Writes the draft, and says whether its files are of no more use: when it is ready, or nobody wants
 * it. When it failed, they can be tried again.
 */
async function write(
  ctx: Ctx,
  id: string,
  documents: Document[],
  options: Parameters<typeof composeDraft>[1],
  ai: boolean,
): Promise<boolean> {
  const here = running.get(id)!;
  const ask: Ask = ({ job, text, keep }) => {
    // Someone who discarded the draft doesn't want to pay for the rest of it.
    if (here.stopped) throw new Stopped();
    return askModel(ctx, job, text, keep);
  };
  let result: { draft: Drafted } | { problem: string };
  try {
    const draft = await composeDraft(documents, options, ai ? ask : null, (progress) => {
      here.progress = progress;
    });
    result = { draft: storable(draft) };
  } catch (error) {
    if (!(error instanceof AppError || error instanceof Stopped)) report(error);
    result = {
      problem:
        error instanceof AppError ? error.message : 'Something went wrong. Try again in a moment.',
    };
  }
  try {
    await withWorkspace(ctx, (tx) =>
      tx
        .update(projectDrafts)
        .set({
          state: 'draft' in result ? 'ready' : 'failed',
          ...result,
        })
        .where(eq(projectDrafts.id, id)),
    );
  } finally {
    running.delete(id);
  }
  return 'draft' in result || here.stopped;
}

/** As many as would be created now: those that are ticked, and what was added to them. */
const issuesKept = sql<number>`(
  select count(*)::int
  from jsonb_array_elements(coalesce(${projectDrafts.draft} -> 'tickets', '[]')) one
  where not coalesce(${projectDrafts.choices} -> 'unticked', '[]') @> jsonb_build_array(one -> 'id')
) + coalesce(jsonb_array_length(${projectDrafts.choices} -> 'added'), 0)`;

export async function listDrafts(ctx: Ctx): Promise<z.input<typeof projectDraftSummary>[]> {
  requirePermission(ctx, 'project.create');
  // Before reading, as in find(): a draft that ends meanwhile mustn't look restarted.
  const wasRunning = new Set(running.keys());
  const rows = await withWorkspace(ctx, (tx) =>
    tx
      .select({
        id: projectDrafts.id,
        name: projectDrafts.name,
        key: projectDrafts.key,
        state: projectDrafts.state,
        createdAt: projectDrafts.createdAt,
        expiresAt: projectDrafts.expiresAt,
        issues: issuesKept,
      })
      .from(projectDrafts)
      .where(mine(ctx))
      .orderBy(desc(projectDrafts.createdAt)),
  );
  return rows.map((row) => ({
    ...row,
    state:
      row.state === 'reading' && !wasRunning.has(row.id) && !running.has(row.id)
        ? 'failed'
        : row.state,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  }));
}

export async function getDraft(ctx: Ctx, id: string) {
  requirePermission(ctx, 'project.create');
  return describe(await withWorkspace(ctx, (tx) => find(tx, ctx, id)));
}

const notReady = () => conflict('draft_not_ready', 'This draft isn’t ready.');

/** Only about what is in the draft, so that nothing else can be kept here. */
function known(draft: Drafted, choices: Choices): Choices {
  const of = (all: { id: string }[]) => new Set(all.map(({ id }) => id));
  const [tickets, out, questions] = [
    of([...draft.tickets, ...draft.workflow]),
    of(draft.leftOut),
    of(draft.questions),
  ];
  return {
    unticked: choices.unticked.filter((id) => tickets.has(id)),
    added: choices.added.filter((id) => out.has(id)),
    dismissed: choices.dismissed.filter((id) => questions.has(id)),
    answers: Object.fromEntries(
      Object.entries(choices.answers).filter(([id]) => questions.has(id)),
    ),
  };
}

export async function saveChoices(ctx: Ctx, id: string, choices: Choices) {
  requirePermission(ctx, 'project.create');
  await withWorkspace(ctx, async (tx) => {
    const { state, draft } = await find(tx, ctx, id, true);
    if (state !== 'ready' || !draft) throw notReady();
    await tx
      .update(projectDrafts)
      .set({ choices: known(draft, choices) })
      .where(eq(projectDrafts.id, id));
  });
}

export async function discardDraft(ctx: Ctx, id: string) {
  requirePermission(ctx, 'project.create');
  const gone = await withWorkspace(ctx, (tx) =>
    tx
      .delete(projectDrafts)
      .where(and(mine(ctx), eq(projectDrafts.id, id)))
      .returning({ id: projectDrafts.id }),
  );
  if (gone.length === 0) throw notFound(what);
  const now = running.get(id);
  if (now) now.stopped = true;
}

/**
 * Creates what is still ticked, through the same services as everyone else, in one transaction: either
 * all of it exists afterwards or nothing does. No sprint is started, and nobody is assigned or
 * invited. The draft is deleted with it, so pressing twice creates one project.
 */
export async function createFromDraft(
  ctx: Ctx,
  id: string,
  { name, key, ...choices }: z.infer<typeof createDraftedBody>,
): Promise<z.input<typeof createdProject>> {
  requirePermission(ctx, 'project.create');
  let wanted = '';
  return withWorkspace(ctx, async (tx) => {
    const row = await find(tx, ctx, id, true);
    const { draft } = row;
    if (row.state !== 'ready' || !draft) throw notReady();
    const { unticked, added, dismissed, answers } = known(draft, choices);
    const kept = [
      ...draft.tickets.filter((one) => !unticked.includes(one.id)),
      ...draft.leftOut.filter((one) => added.includes(one.id)),
    ];
    if (kept.length === 0) {
      throw invalid({ unticked: 'Nothing is ticked, so there is nothing to create.' });
    }
    wanted = key ?? row.key;
    const project = await createProjectIn(tx, ctx, { name: name ?? row.name, key: wanted });

    const epicKeys = new Map<string, string>();
    let number = 0;
    // They are numbered one after the other, so a key is known without reading it again.
    const create = async (input: Omit<Parameters<typeof createIssueIn>[3], 'project'>) => {
      await createIssueIn(tx, ctx, project, input);
      number += 1;
      return `${project.key}-${number}`;
    };
    for (const epic of draft.epics) {
      if (!kept.some((one) => one.epic === epic.id)) continue;
      epicKeys.set(
        epic.id,
        await create({ type: 'epic', title: epic.name, description: epic.notes }),
      );
    }
    const used = draft.sprints.filter(({ id }) => kept.some((one) => one.sprint === id));
    // An answer about the whole project, such as when it must be ready, has no issue to stand in.
    const answered = draft.questions
      .filter((one) => one.tickets.length === 0 && answers[one.id])
      .map((one) => `${one.question} ${answers[one.id]}`);
    // The same for the day in the documents, unless an answer is about it.
    const day = draft.deadline?.day;
    const goal = [
      ...(day && answered.length === 0 ? [`To be ready by ${dayInWords(day)}.`] : []),
      ...answered,
    ]
      .join('\n')
      .slice(0, 500);
    const sprintIds = new Map<string, string>();
    for (const [index, sprint] of used.entries()) {
      const last = index === used.length - 1;
      const { name, startsOn, endsOn } = sprint;
      sprintIds.set(
        sprint.id,
        await createSprintIn(tx, ctx, project, {
          name,
          startsOn,
          endsOn,
          ...(last && goal !== '' ? { goal } : {}),
        }),
      );
    }
    for (const one of kept) {
      await create({
        type: one.type,
        title: one.title,
        description: descriptionOf(one, draft, answers, dismissed),
        points: one.points,
        parent: one.epic === null ? null : (epicKeys.get(one.epic) ?? null),
        sprintId: one.sprint === null ? null : (sprintIds.get(one.sprint) ?? null),
      });
    }
    const workflow = draft.workflow.filter((part) => !unticked.includes(part.id));
    if (workflow.length > 0) await saveWorkflowParts(tx, ctx, project, workflow);
    await tx.delete(projectDrafts).where(eq(projectDrafts.id, id));
    return { key: project.key, name: project.name, issues: kept.length };
  }).catch((error: unknown) => sayKeyTaken(error, wanted));
}

/** Drafts of every workspace, once they are 7 days old. */
export async function forgetOldDrafts() {
  const { rows } = await database().execute<{ removed: number }>(
    sql`select project_drafts_forget() as removed`,
  );
  return rows[0]!.removed;
}
