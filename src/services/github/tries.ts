import { sql } from 'drizzle-orm';
import type { Tx } from '../../db/client.js';
import { pullRequestTries } from '../../db/schema.js';
import type { Try } from './reading.js';

/**
 * Remembers how commits did, one row for each. Tests that fail and then pass on the same commit were
 * only unsteady, so the later result counts. "Changes requested" stays, whatever the tests say.
 */
export async function saveTries(
  tx: Tx,
  pull: { id: string; workspaceId: string },
  tries: Try[],
): Promise<void> {
  const byCommit = new Map<string, Try>();
  for (const one of tries) {
    const known = byCommit.get(one.commit);
    // Of several reviews of one commit, the first that wanted changes.
    const replaces =
      !known ||
      (one.result === 'changes' && (known.result !== 'changes' || one.at < known.at)) ||
      (known.result !== 'changes' && one.at > known.at);
    if (replaces) byCommit.set(one.commit, one);
  }
  if (byCommit.size === 0) return;
  await tx
    .insert(pullRequestTries)
    .values(
      [...byCommit.values()].map(({ commit, result, at }) => ({
        workspaceId: pull.workspaceId,
        pullRequestId: pull.id,
        commit,
        result,
        happenedAt: at,
      })),
    )
    .onConflictDoUpdate({
      target: [pullRequestTries.pullRequestId, pullRequestTries.commit],
      set: { result: sql`excluded.result`, happenedAt: sql`excluded.happened_at` },
      // An answer that was asked for earlier can arrive last. Then its result is the older one.
      setWhere: sql`${pullRequestTries}.result <> 'changes'
        and ${pullRequestTries}.result <> excluded.result
        and (excluded.result = 'changes' or excluded.happened_at >= ${pullRequestTries}.happened_at)`,
    });
}
