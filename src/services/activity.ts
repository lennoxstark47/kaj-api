import type { Tx } from '../db/client.js';
import { activity } from '../db/schema.js';
import type { Ctx } from './context.js';

type Change = {
  projectId?: string;
  issueId?: string;
  /** It happened on GitHub. */
  githubInstallationId?: string;
  action: string;
  field?: string;
  oldValue?: unknown;
  newValue?: unknown;
};

/** Records a change. It needs the transaction that makes the change, so neither exists alone. */
export async function record(
  tx: Tx,
  ctx: Pick<Ctx, 'workspaceId' | 'userId' | 'accessTokenId' | 'requestId'>,
  change: Change,
) {
  await tx.insert(activity).values({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    accessTokenId: ctx.accessTokenId,
    requestId: ctx.requestId,
    ...change,
  });
}
