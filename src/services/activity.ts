import type { Tx } from '../db/client.js';
import { activity } from '../db/schema.js';
import { noticeChange } from './automation/events.js';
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

/** Records a change, and starts the rules that wait for it. It needs the transaction that makes the change, so neither exists alone. */
export async function record(
  tx: Tx,
  ctx: Pick<Ctx, 'workspaceId' | 'userId' | 'accessTokenId' | 'requestId' | 'automation'>,
  change: Change,
) {
  const [row] = await tx
    .insert(activity)
    .values({
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      accessTokenId: ctx.accessTokenId,
      automationRuleId: ctx.automation?.ruleId ?? null,
      requestId: ctx.requestId,
      ...change,
    })
    .returning({ id: activity.id });
  await noticeChange(tx, ctx, change, row!.id);
  return row!.id;
}
