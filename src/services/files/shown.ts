import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Tx } from '../../db/client.js';
import { attachments, users } from '../../db/schema.js';
import type { Ctx } from '../context.js';
import { can, type ProjectAccess } from '../permissions.js';
import { isImage } from './kinds.js';

export type AttachmentRow = typeof attachments.$inferSelect;

/**
 * 5 MB exactly, as computers count. nginx in front of Kaj takes no more, and S3 no less, apart from the
 * last part.
 */
export const partBytes = 5 * 1024 * 1024;
export const partsOf = (bytes: number) => Math.ceil(bytes / partBytes);

export const mayDelete = (ctx: Ctx, project: ProjectAccess, file: AttachmentRow) =>
  can(ctx, 'attachment.delete_any', project) ||
  (file.addedBy === ctx.userId && can(ctx, 'issue.write', project));

export const showAttachment = (
  ctx: Ctx,
  project: ProjectAccess,
  file: AttachmentRow,
  by: { id: string; name: string },
) => ({
  id: file.id,
  name: file.name,
  bytes: file.bytes,
  image: isImage(file.type),
  by,
  at: file.createdAt.toISOString(),
  canDelete: mayDelete(ctx, project, file),
});

/** The files of an issue, oldest first. Whoever may read the issue may see them. */
export async function attachmentsOn(tx: Tx, ctx: Ctx, project: ProjectAccess, issueId: string) {
  const rows = await tx
    .select({ file: attachments, by: { id: users.id, name: users.name } })
    .from(attachments)
    .innerJoin(users, eq(users.id, attachments.addedBy))
    .where(
      and(
        eq(attachments.issueId, issueId),
        isNotNull(attachments.readyAt),
        isNull(attachments.removedAt),
      ),
    )
    .orderBy(asc(attachments.createdAt), asc(attachments.id));
  return rows.map(({ file, by }) => showAttachment(ctx, project, file, by));
}
