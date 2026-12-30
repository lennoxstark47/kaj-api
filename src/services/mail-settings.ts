import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { mailSettings, updateMailSettingsBody } from '../contract/index.js';
import { withWorkspace } from '../db/client.js';
import { workspaces } from '../db/schema.js';
import { record } from './activity.js';
import type { Ctx } from './context.js';
import { invalid } from './errors.js';
import { inOrder, mailServices } from './mail.js';
import { requirePermission } from './permissions.js';

const describe = (chosen: string | null): z.input<typeof mailSettings> => {
  // Names only. Their logins stay in the server's settings.
  const services = inOrder(chosen).map(({ id, name }) => ({ id, name }));
  return { services };
};

export async function getMailSettings(ctx: Ctx) {
  requirePermission(ctx, 'workspace.integrations');
  const [row] = await withWorkspace(ctx, (tx) =>
    tx.select({ chosen: workspaces.mailService }).from(workspaces),
  );
  return describe(row!.chosen);
}

/** Which service a workspace's invitations go through first. The other stays the backup. */
export async function updateMailSettings(
  ctx: Ctx,
  { first }: z.infer<typeof updateMailSettingsBody>,
) {
  requirePermission(ctx, 'workspace.integrations');
  if (!mailServices().some(({ id }) => id === first)) {
    throw invalid({ first: 'Choose one of the services in the list' });
  }
  await withWorkspace(ctx, async (tx) => {
    const [before] = await tx.select().from(workspaces).for('update');
    const old = inOrder(before!.mailService)[0]!.id;
    await tx
      .update(workspaces)
      .set({ mailService: first })
      .where(eq(workspaces.id, ctx.workspaceId));
    if (old === first) return;
    await record(tx, ctx, {
      action: 'workspace.updated',
      field: 'mail_service',
      oldValue: old,
      newValue: first,
    });
  });
  return describe(first);
}
