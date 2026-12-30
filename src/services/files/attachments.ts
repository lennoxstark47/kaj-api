import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { config } from '../../config.js';
import type { newAttachmentBody } from '../../contract/index.js';
import { database, withWorkspace, type Tx } from '../../db/client.js';
import { attachments, issues, projects, users } from '../../db/schema.js';
import { record } from '../activity.js';
import type { Ctx } from '../context.js';
import { AppError, conflict, forbidden, invalid, notFound } from '../errors.js';
import { findIssue } from '../issue-views.js';
import { requirePermission } from '../permissions.js';
import { findProject, type FoundProject } from '../projects.js';
import { limits } from '../rate-limit.js';
import { fileCdn } from './cdn.js';
import { cleanName, endingOf, isAllowed, isImage, sentAs, typeOf } from './kinds.js';
import { mayDelete, partBytes, partsOf, showAttachment, type AttachmentRow } from './shown.js';
import { fileStorage } from './storage.js';

/*
 * Files on issues. The browser says what it wants to send, and then sends it in parts, which are kept
 * as they come. The first part shows whether the file is what its name says. With the last part the
 * file is put together, and only then does anyone else see it.
 *
 * Storage is slow and can't take part in a transaction, so it is never waited for inside one.
 */

const mostOnIssue = 200;
export const mostFileBytes = () => (fileStorage() ? config().ATTACHMENTS_MAX_MB * 1_000_000 : null);

const storageOrRefuse = () => {
  const storage = fileStorage();
  if (!storage) throw conflict('files_off', 'Files are not set up in Kaj yet. Ask your admin.');
  return storage;
};
export const keyOf = (file: { workspaceId: string; id: string }) =>
  `${file.workspaceId}/${file.id}`;

function requireOpen(project: FoundProject, issue?: { archivedAt: Date | null }) {
  if (issue?.archivedAt || project.archivedAt) {
    throw conflict('issue_archived', 'This is archived. Restore it before changing its files.');
  }
}

export async function startAttachment(
  ctx: Ctx,
  projectKey: string,
  input: z.infer<typeof newAttachmentBody>,
) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, projectKey);
    requirePermission(ctx, 'issue.write', project);
    const found = input.issue ? await findIssue(tx, ctx, input.issue) : null;
    if (found && found.project.id !== project.id) throw notFound('This issue');
    requireOpen(project, found?.issue);
    storageOrRefuse();
    const name = cleanName(input.name);
    if (!isAllowed(name)) {
      const ending = endingOf(name);
      throw new AppError(
        415,
        'file_type',
        ending ? `Kaj doesn't take .${ending} files.` : 'This file has no ending, such as .pdf.',
      );
    }
    const most = config().ATTACHMENTS_MAX_MB;
    if (input.bytes > most * 1_000_000) {
      throw new AppError(413, 'too_large', `A file can have ${most} MB at most.`);
    }
    if (found && (await tx.$count(attachments, onIssue(found.issue.id))) >= mostOnIssue) {
      throw conflict('too_many_files', `An issue can have ${mostOnIssue} files at most.`);
    }
    limits.attachments.take(ctx.userId);
    const [file] = await tx
      .insert(attachments)
      .values({
        workspaceId: ctx.workspaceId,
        projectId: project.id,
        issueId: found?.issue.id ?? null,
        addedBy: ctx.userId,
        name,
        bytes: input.bytes,
      })
      .returning({ id: attachments.id });
    return { id: file!.id, partBytes, parts: partsOf(input.bytes) };
  });
}

const onIssue = (issueId: string) =>
  and(eq(attachments.issueId, issueId), isNull(attachments.removedAt));

/** The file, its project and its issue, or "not found" if you can't know that it exists. */
async function findAttachment(tx: Tx, ctx: Ctx, id: string, lock = false) {
  const query = tx
    .select({
      file: attachments,
      projectKey: projects.key,
      archivedAt: issues.archivedAt,
      by: { id: users.id, name: users.name },
    })
    .from(attachments)
    .innerJoin(projects, eq(projects.id, attachments.projectId))
    .innerJoin(users, eq(users.id, attachments.addedBy))
    .leftJoin(issues, eq(issues.id, attachments.issueId))
    .where(and(eq(attachments.id, id), isNull(attachments.removedAt)));
  const [found] = await (lock ? query.for('update', { of: attachments }) : query);
  if (!found) throw notFound('This file');
  const { file, by } = found;
  const project = await findProject(tx, ctx, found.projectKey, { what: 'This file' });
  // Until it is on an issue and complete, it is only there for the person who adds it.
  if ((!file.issueId || !file.readyAt) && file.addedBy !== ctx.userId) throw notFound('This file');
  return { file, project, by, issue: { archivedAt: found.archivedAt } };
}

/** Keeps one part. The answer to the last one is the file. A part can be sent again if its answer was lost. */
export async function receivePart(ctx: Ctx, id: string, part: number, bytes: Uint8Array) {
  const storage = storageOrRefuse();
  const { file, project, by } = await withWorkspace(ctx, async (tx) => {
    const found = await findAttachment(tx, ctx, id);
    if (found.file.addedBy !== ctx.userId) throw notFound('This file');
    requirePermission(ctx, 'issue.write', found.project);
    requireOpen(found.project, found.issue);
    return found;
  });
  if (file.readyAt) return { attachment: showAttachment(ctx, project, file, by) };
  const parts = partsOf(file.bytes);
  if (part > parts) throw notFound('This part');
  if (part > file.partsReceived + 1) {
    throw conflict('part_missing', 'An earlier part of this file is missing. Add it again.');
  }
  const expected = part < parts ? partBytes : file.bytes - partBytes * (parts - 1);
  if (bytes.length !== expected) throw invalid({ bytes: 'The file was cut off. Add it again.' });
  const type = part === 1 ? typeOf(file.name, bytes) : file.type;
  if (!type) {
    throw new AppError(
      415,
      'file_type',
      `This isn't really a .${endingOf(file.name)} file, so Kaj doesn't take it.`,
    );
  }
  const key = keyOf(file);
  const kept = sentAs(file.name, type);
  let upload = file.upload;
  if (parts === 1) await storage.put(key, bytes, kept);
  else {
    // Part 1 again begins again, because its answer was lost.
    if (part === 1 || !upload) upload = { id: await storage.begin(key, kept), tags: [] };
    const tags = upload.tags.slice(0, part - 1);
    tags.push(await storage.part(key, upload.id, part, bytes));
    upload = { ...upload, tags };
    if (part === parts) {
      try {
        await storage.finish(key, upload.id, tags);
      } catch (error) {
        // The same part, sent twice, may have finished it a moment ago.
        const now = await withWorkspace(ctx, (tx) => findAttachment(tx, ctx, id));
        if (!now.file.readyAt) throw error;
      }
    }
  }

  return withWorkspace(ctx, async (tx) => {
    const now = await findAttachment(tx, ctx, id, true);
    if (now.file.readyAt) return { attachment: showAttachment(ctx, project, now.file, by) };
    requireOpen(now.project, now.issue);
    const ready = part === parts;
    const [saved] = await tx
      .update(attachments)
      .set({
        type,
        partsReceived: part,
        upload: ready ? null : upload,
        ...(ready ? { readyAt: new Date() } : {}),
      })
      .where(eq(attachments.id, id))
      .returning();
    if (!ready) return { attachment: null };
    if (saved!.issueId) await recordFile(tx, ctx, saved!, 'added');
    return { attachment: showAttachment(ctx, project, saved!, by) };
  });
}

const recordFile = (tx: Tx, ctx: Ctx, file: AttachmentRow, what: 'added' | 'removed') =>
  record(tx, ctx, {
    projectId: file.projectId,
    issueId: file.issueId!,
    action: `attachment.${what}`,
    [what === 'added' ? 'newValue' : 'oldValue']: { attachmentId: file.id, name: file.name },
  });

/** Puts files on the issue that was being written while they were added. */
export async function attachTo(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  issueId: string,
  ids: string[],
) {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return;
  const files = await tx
    .update(attachments)
    .set({ issueId })
    .where(
      and(
        inArray(attachments.id, wanted),
        eq(attachments.projectId, project.id),
        eq(attachments.addedBy, ctx.userId),
        isNull(attachments.issueId),
        isNotNull(attachments.readyAt),
        isNull(attachments.removedAt),
      ),
    )
    .returning();
  if (files.length !== wanted.length) {
    throw invalid({ attachments: 'A file isn’t there any more. Remove it and add it again.' });
  }
  for (const file of files) await recordFile(tx, ctx, file, 'added');
}

export async function readAttachment(ctx: Ctx, id: string, download: boolean) {
  const file = await withWorkspace(ctx, async (tx) => {
    const { file, project } = await findAttachment(tx, ctx, id);
    requirePermission(ctx, 'project.view', project);
    return file;
  });
  if (!file.readyAt) throw notFound('This file');
  const sent = sentAs(file.name, file.type);
  const cdn = fileCdn();
  return {
    id: file.id,
    bytes: file.bytes,
    type: sent.type,
    disposition: download ? sent.download : sent.disposition,
    // CloudFront sends a file as S3 keeps it. A picture is kept to be shown, so Kaj itself sends one
    // that is to be saved.
    address: cdn && !(download && isImage(file.type)) ? cdn.sign(keyOf(file)) : null,
    read: () => storageOrRefuse().read(keyOf(file)),
  };
}
export type ReadableFile = Awaited<ReturnType<typeof readAttachment>>;

/** Nobody can open it any more. Its bytes are erased 30 days later, by eraseOldFiles. */
export async function removeAttachment(ctx: Ctx, id: string) {
  await withWorkspace(ctx, async (tx) => {
    const { file, project, issue } = await findAttachment(tx, ctx, id, true);
    requirePermission(ctx, 'issue.write', project);
    if (!mayDelete(ctx, project, file)) throw forbidden('attachment.delete_any');
    requireOpen(project, issue);
    await tx
      .update(attachments)
      .set({ removedAt: new Date(), removedBy: ctx.userId })
      .where(eq(attachments.id, id));
    if (file.issueId && file.readyAt) await recordFile(tx, ctx, file, 'removed');
  });
}

type Old = { id: string; workspace_id: string };

/**
 * Erases what was removed 30 days ago, and what never got onto an issue within 7 days. In every
 * workspace. The bytes go first: if that fails, the row is still there to try again.
 */
export async function eraseOldFiles() {
  const storage = fileStorage();
  if (!storage) return 0;
  const { rows } = await database().execute<Old>(sql`select * from attachments_to_erase()`);
  for (const row of rows) {
    // Parts that were never put together are erased by a rule of the bucket.
    await storage.remove(keyOf({ workspaceId: row.workspace_id, id: row.id }));
    await database().execute(sql`select attachment_erased(${row.id})`);
  }
  return rows.length;
}
