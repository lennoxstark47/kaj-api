import { createHash } from 'node:crypto';
import { and, eq, lt, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { requestKeys } from '../db/schema.js';
import type { Ctx } from './context.js';
import { conflict } from './errors.js';

const lifetimeMs = 24 * 60 * 60 * 1000;

/**
 * Runs work once for each request id. Repeating the request within 24 hours returns the first answer
 * and changes nothing. The answer is saved in the transaction that makes the change.
 */
export async function once<T extends object>(
  tx: Tx,
  ctx: Ctx,
  requestId: string | undefined,
  request: { tool: string; input: unknown },
  work: () => Promise<T>,
): Promise<T> {
  const accessTokenId = ctx.accessTokenId;
  if (!requestId || !accessTokenId) return work();
  // A second copy sent at the same moment waits here until the first has finished.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`${accessTokenId}:${requestId}`}, 0))`,
  );
  const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  await tx
    .delete(requestKeys)
    .where(
      and(eq(requestKeys.accessTokenId, accessTokenId), lt(requestKeys.expiresAt, new Date())),
    );
  const [first] = await tx
    .select({ response: requestKeys.response })
    .from(requestKeys)
    .where(and(eq(requestKeys.accessTokenId, accessTokenId), eq(requestKeys.key, requestId)));
  if (first) {
    const saved = first.response as { fingerprint: string; answer: T };
    if (saved.fingerprint !== fingerprint) {
      throw conflict(
        'request_id_used',
        `The request_id "${requestId}" was already used for a different request. Nothing was changed. Use a new one.`,
      );
    }
    return saved.answer;
  }
  const answer = await work();
  await tx.insert(requestKeys).values({
    workspaceId: ctx.workspaceId,
    accessTokenId,
    key: requestId,
    response: { fingerprint, answer },
    expiresAt: new Date(Date.now() + lifetimeMs),
  });
  return answer;
}
