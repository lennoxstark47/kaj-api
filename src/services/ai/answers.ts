import { createHmac } from 'node:crypto';
import { and, gt, inArray, sql } from 'drizzle-orm';
import { database, withWorkspace } from '../../db/client.js';
import { aiAnswers } from '../../db/schema.js';
import { config } from '../../config.js';
import type { Ctx } from '../context.js';
import type { JobName } from './models.js';

/*
 * Answers that were paid for once. They are found by the text itself, which the person who asks has in
 * front of them, and only in their own workspace. So nobody gets an answer about a text that they
 * can't see. Code that reads a text for someone must check that they may see it before it comes here.
 */

const days = sql`interval '30 days'`;

export type Known = { answer: unknown; writtenAt: Date };

/** Keyed, so that a copy of the database alone can't be used to check what a text says. */
export const fingerprint = (...parts: string[]) =>
  createHmac('sha256', config().KAJ_SECRET).update(JSON.stringify(parts)).digest('hex');

export async function recall(ctx: Ctx, prints: string[]): Promise<Map<string, Known>> {
  if (prints.length === 0) return new Map();
  const rows = await withWorkspace(ctx, (tx) =>
    tx
      .select({
        print: aiAnswers.fingerprint,
        answer: aiAnswers.answer,
        // An expired answer is replaced in its old row, so when the row was made doesn't say it.
        writtenAt: sql`${aiAnswers.expiresAt} - ${days}`.mapWith(aiAnswers.expiresAt),
      })
      .from(aiAnswers)
      .where(and(inArray(aiAnswers.fingerprint, prints), gt(aiAnswers.expiresAt, sql`now()`))),
  );
  return new Map(rows.map(({ print, ...known }) => [print, known]));
}

export async function remember(ctx: Ctx, job: JobName, answers: Map<string, unknown>) {
  if (answers.size === 0) return;
  await withWorkspace(ctx, (tx) =>
    tx
      .insert(aiAnswers)
      .values(
        // In one order, so that two requests with the same sentences can't wait for each other.
        [...answers]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([print, answer]) => ({
            workspaceId: ctx.workspaceId,
            fingerprint: print,
            job,
            answer,
            expiresAt: sql`now() + ${days}`,
          })),
      )
      .onConflictDoUpdate({
        target: [aiAnswers.workspaceId, aiAnswers.fingerprint],
        set: { answer: sql`excluded.answer`, expiresAt: sql`excluded.expires_at` },
      }),
  );
}

/** Answers of every workspace, once they are 30 days old. */
export async function forgetOldAnswers() {
  const { rows } = await database().execute<{ removed: number }>(
    sql`select ai_forget_answers() as removed`,
  );
  return rows[0]!.removed;
}
