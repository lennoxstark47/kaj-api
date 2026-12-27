import { and, eq, gte, sql } from 'drizzle-orm';
import { withWorkspace, type Tx } from '../../db/client.js';
import { aiRequests, aiSettings } from '../../db/schema.js';
import type { Ctx } from '../context.js';
import { conflict } from '../errors.js';
import { mostPrice, type JobName } from './models.js';

/* What AI costs a workspace. Money is only ever added up by PostgreSQL, which doesn't round it. */

/** A month begins at midnight in UTC, for everyone. */
const thisMonth = sql`date_trunc('month', now() at time zone 'utc') at time zone 'utc'`;

/** Dollars, with what is set aside for requests that are still being answered. */
export async function spentThisMonth(tx: Tx) {
  const [row] = await tx
    .select({ spent: sql<string>`coalesce(sum(${aiRequests.cost}), 0)` })
    .from(aiRequests)
    .where(gte(aiRequests.createdAt, thisMonth));
  return Number(row!.spent);
}

/**
 * The most a request can cost. No token is shorter than a byte, so the text can't have more tokens
 * than bytes. The rest is what providers add around it.
 */
export function mostCost(sent: string, mostTokensOut: number) {
  const tokensIn = Buffer.byteLength(sent) + 300;
  return (tokensIn * mostPrice.in + mostTokensOut * mostPrice.out) / 1e6;
}

/**
 * Sets that much aside before asking, or refuses at the limit. The row of settings is locked, so two
 * requests at the last cent take turns and can't both pass.
 */
export function setAside(ctx: Ctx, job: JobName, model: string, most: number) {
  return withWorkspace(ctx, async (tx) => {
    const [settings] = await tx
      .select({ enabled: aiSettings.enabled, limit: aiSettings.monthlyLimitCents })
      .from(aiSettings)
      .for('update');
    if (!settings?.enabled) throw aiOff();
    if ((await spentThisMonth(tx)) + most > settings.limit / 100) {
      throw conflict(
        'ai_limit',
        'AI has reached this month’s spending limit. It starts again on the 1st, or a workspace admin can raise it.',
      );
    }
    const [row] = await tx
      .insert(aiRequests)
      .values({
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        job,
        model,
        cost: most.toFixed(10),
        result: 'waiting',
      })
      .returning({ id: aiRequests.id });
    return row!.id;
  });
}

type Outcome = {
  result: 'done' | 'shape' | 'refused' | 'failed';
  milliseconds: number;
  model?: string;
  tokensIn?: number;
  tokensOut?: number;
  /** Empty when nobody knows. Then what was set aside stays counted. */
  cost: number | null;
};

/** Puts what it really cost in place of what was set aside. */
export async function settle(ctx: Ctx, id: string, { cost, ...outcome }: Outcome) {
  await withWorkspace(ctx, (tx) =>
    tx
      .update(aiRequests)
      .set({ ...outcome, ...(cost === null ? {} : { cost: cost.toFixed(10) }) })
      .where(and(eq(aiRequests.id, id), eq(aiRequests.result, 'waiting'))),
  );
}

export const aiOff = () =>
  conflict('ai_off', 'AI is turned off. A workspace admin can turn it on in Settings, AI.');
