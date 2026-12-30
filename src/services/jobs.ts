import { and, eq, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { database, withWorkspace, type Tx } from '../db/client.js';
import { jobs } from '../db/schema.js';

/*
 * Work that happens after a request, kept in PostgreSQL. A job can run twice: when the server stops
 * halfway, another worker takes it 5 minutes later. So every kind of job must be safe to repeat.
 */

export const maxAttempts = 8;
const atOnce = 2; // The server has 10 database connections, and requests come first.
const lookEveryMs = 2000;

export type Job = { id: string; workspaceId: string; attempt: number };

/** One kind of job. The payload holds ids only, never titles or text. */
export type JobKind<P extends Record<string, string | number> = Record<string, string | number>> = {
  name: string;
  payload: z.ZodType<P>;
  run: (job: Job, payload: P) => Promise<void>;
};
/** Enough to save a job, for code that doesn't need to know how it is done. */
export type JobName<P extends Record<string, string | number>> = Pick<
  JobKind<P>,
  'name' | 'payload'
>;
// Kinds with different payloads, in one list.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyJobKind = JobKind<any>;

/** Saves a job in the transaction of the change that needs it. */
export async function addJob<P extends Record<string, string | number>>(
  tx: Tx,
  workspaceId: string,
  kind: JobName<P>,
  payload: P,
) {
  await tx
    .insert(jobs)
    .values({ workspaceId, kind: kind.name, payload: kind.payload.parse(payload) });
}

/**
 * The same, unless an equal job is still waiting for its first try. For work that reads how things
 * are now: the one that waits will read what this one would have.
 */
export async function addJobOnce<P extends Record<string, string | number>>(
  tx: Tx,
  workspaceId: string,
  kind: JobName<P>,
  payload: P,
) {
  const same = and(
    eq(jobs.kind, kind.name),
    sql`${jobs.payload} = ${JSON.stringify(kind.payload.parse(payload))}::jsonb`,
    isNull(jobs.finishedAt),
    isNull(jobs.failedAt),
    isNull(jobs.takenUntil),
    eq(jobs.attempts, 0),
  );
  const [waiting] = await tx.select({ id: jobs.id }).from(jobs).where(same).limit(1);
  if (!waiting) await addJob(tx, workspaceId, kind, payload);
}

/** Thrown by a job that was told to wait. It runs again at that time, and this doesn't count as a try. */
export class WaitUntil extends Error {
  constructor(readonly time: Date) {
    super('Told to wait');
  }
}

/** 30 seconds after the first error, then three times longer each time. The last wait is 6 hours. */
const waitSeconds = (attempt: number) => 30 * 3 ** (attempt - 1);

async function takeJob(): Promise<Job | undefined> {
  const { rows } = await database().execute<{
    job_id: string;
    workspace_id: string;
    attempt: number;
  }>(sql`select * from jobs_take(1)`);
  const row = rows[0];
  return row && { id: row.job_id, workspaceId: row.workspace_id, attempt: row.attempt };
}

/** What the server may log about a job that went wrong. */
export type JobProblem = Job & { kind?: string; gaveUp: boolean };
type OnError = (error: unknown, job?: JobProblem) => void;

async function runJob(job: Job, kinds: AnyJobKind[], onError: OnError) {
  const inside = <T>(fn: (tx: Tx) => Promise<T>) =>
    withWorkspace({ workspaceId: job.workspaceId, userId: null }, fn);
  // If this took longer than 5 minutes, another worker has the job now, and its ending is what counts.
  const stillOurs = and(eq(jobs.id, job.id), eq(jobs.attempts, job.attempt));
  const end = (values: Partial<typeof jobs.$inferInsert>) =>
    inside((tx) =>
      tx
        .update(jobs)
        .set({ takenUntil: null, ...values })
        .where(stillOurs),
    );
  let name: string | undefined;
  try {
    const [row] = await inside((tx) =>
      tx.select({ kind: jobs.kind, payload: jobs.payload }).from(jobs).where(eq(jobs.id, job.id)),
    );
    name = row?.kind;
    const kind = kinds.find((one) => one.name === name);
    if (!row || !kind) throw new Error('No code for this kind of job');
    await kind.run(job, kind.payload.parse(row.payload));
    await end({ finishedAt: new Date() });
  } catch (error) {
    if (error instanceof WaitUntil) {
      await end({ runAt: error.time, attempts: job.attempt - 1 });
      return;
    }
    const gaveUp = job.attempt >= maxAttempts;
    onError(error, { ...job, ...(name ? { kind: name } : {}), gaveUp });
    await end(
      gaveUp
        ? { failedAt: new Date() }
        : { runAt: new Date(Date.now() + waitSeconds(job.attempt) * 1000) },
    );
  }
}

/**
 * Starts working through the jobs. The answer stops it: no new job is taken, and it resolves when
 * the ones that are running have ended.
 */
export function startWorker(kinds: AnyJobKind[], onError: OnError) {
  let stopped = false;
  const wakers = new Set<() => void>();
  const pause = () =>
    new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, lookEveryMs);
      wakers.add(wake);
    });
  const work = async () => {
    while (!stopped) {
      try {
        const job = await takeJob();
        if (job) await runJob(job, kinds, onError);
        else await pause();
      } catch (error) {
        // The database is away. The job, if there was one, is free again after 5 minutes.
        onError(error);
        if (!stopped) await pause();
      }
    }
  };
  const working = Array.from({ length: atOnce }, work);
  return async () => {
    stopped = true;
    for (const wake of wakers) wake();
    await Promise.all(working);
  };
}

export async function removeFinishedJobs() {
  const { rows } = await database().execute<{ removed: number }>(
    sql`select jobs_remove_finished() as removed`,
  );
  return rows[0]!.removed;
}
