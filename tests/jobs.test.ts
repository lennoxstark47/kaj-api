import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { database, withWorkspace } from '../src/db/client.js';
import {
  addJob,
  removeFinishedJobs,
  startWorker,
  WaitUntil,
  type Job,
  type JobKind,
  type JobProblem,
} from '../src/services/jobs.js';
import { asOwner, createWorld, type World } from './helpers/world.js';

let a: World;
let b: World;
beforeAll(async () => {
  [a, b] = await Promise.all([createWorld(), createWorld()]);
});

type Row = {
  id: string;
  attempts: number;
  finished_at: Date | null;
  failed_at: Date | null;
  taken_until: Date | null;
  wait: number;
};
const rowsOf = (world: World) =>
  asOwner<Row>(
    `select id, attempts, finished_at, failed_at, taken_until,
       extract(epoch from run_at - now())::float as wait
     from jobs where workspace_id = $1 order by created_at`,
    [world.workspaceId],
  );
const inside = (world: World) => ({ workspaceId: world.workspaceId, userId: null });

/** A kind of job that does what the test says. Its name is new, so tests can't disturb each other. */
function kindThat(
  run: (job: Job, payload: { n: number }) => Promise<void>,
): JobKind<{ n: number }> {
  return { name: `test.${randomUUID()}`, payload: z.object({ n: z.number() }), run };
}
const add = (world: World, kind: JobKind<{ n: number }>, n = 1) =>
  withWorkspace(inside(world), (tx) => addJob(tx, world.workspaceId, kind, { n }));

const stops: (() => Promise<void>)[] = [];
const problems: (JobProblem | undefined)[] = [];
const start = (kind: JobKind<{ n: number }>) => {
  const stop = startWorker([kind], (_error, job) => problems.push(job));
  stops.push(stop);
  return stop;
};
// All test files share one database, and a worker takes any job it finds. So no other file may run a
// worker, or leave a job that isn't finished.
beforeEach(async () => {
  await asOwner('delete from jobs where workspace_id = any($1)', [[a.workspaceId, b.workspaceId]]);
  problems.length = 0;
});
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});

const until = (check: () => unknown) => expect.poll(check, { timeout: 8000, interval: 20 });
const take = async (limit: number) =>
  (
    await database().execute<{ job_id: string; workspace_id: string; attempt: number }>(
      sql`select * from jobs_take(${limit})`,
    )
  ).rows;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('saving a job', () => {
  it('exists only if its change was saved', async () => {
    const kind = kindThat(async () => {});
    const change = (fail: boolean) =>
      withWorkspace({ workspaceId: a.workspaceId, userId: a.admin.id }, async (tx) => {
        await tx.execute(sql`update projects set name = ${`Saved ${!fail}`} where key = 'MED'`);
        await addJob(tx, a.workspaceId, kind, { n: 1 });
        if (fail) throw new Error('no');
      });
    await expect(change(true)).rejects.toThrow('no');
    expect(await rowsOf(a)).toHaveLength(0);
    await change(false);
    expect(await rowsOf(a)).toHaveLength(1);
  });

  it("can't be saved in another workspace", async () => {
    const kind = kindThat(async () => {});
    const wrong = withWorkspace(inside(a), (tx) => addJob(tx, b.workspaceId, kind, { n: 1 }));
    await expect(wrong).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/row-level security/) },
    });
  });
});

describe('taking a job', () => {
  it('gives each job to one worker, however many ask at once', async () => {
    const kind = kindThat(async () => {});
    await Promise.all(Array.from({ length: 40 }, (_, n) => add(n % 2 ? a : b, kind, n)));
    // Each asks for its own connection, so they really run side by side.
    const taken = (await Promise.all(Array.from({ length: 30 }, () => take(2)))).flat();
    const more = (await Promise.all(Array.from({ length: 10 }, () => take(2)))).flat();
    const ids = [...taken, ...more].map((job) => job.job_id);
    expect(ids).toHaveLength(40);
    expect(new Set(ids).size).toBe(40);
  });

  it('never hands out more than asked for', async () => {
    const kind = kindThat(async () => {});
    for (let n = 0; n < 5; n += 1) await add(a, kind, n);
    expect(await take(2)).toHaveLength(2);
  });

  it('takes the job of a stopped worker again, but only after 5 minutes', async () => {
    await add(
      a,
      kindThat(async () => {}),
    );
    expect(await take(1)).toMatchObject([{ workspace_id: a.workspaceId, attempt: 1 }]);
    // That worker is never heard of again.
    expect(await take(1)).toEqual([]);
    const [row] = await rowsOf(a);
    const minutes = (row!.taken_until!.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(4.8);
    expect(minutes).toBeLessThan(5.1);
    await asOwner(`update jobs set taken_until = now() - interval '1 second' where id = $1`, [
      row!.id,
    ]);
    expect(await take(1)).toMatchObject([{ job_id: row!.id, attempt: 2 }]);
  });

  it('gives up on a job that stopped the server 8 times', async () => {
    await add(
      a,
      kindThat(async () => {}),
    );
    await asOwner(
      `update jobs set attempts = 8, taken_until = now() - interval '1 second' where workspace_id = $1`,
      [a.workspaceId],
    );
    expect(await take(1)).toEqual([]);
    expect((await rowsOf(a))[0]!.failed_at).not.toBeNull();
  });

  it('leaves jobs of a suspended workspace waiting', async () => {
    await add(
      a,
      kindThat(async () => {}),
    );
    const suspend = (on: boolean) =>
      asOwner(`update workspaces set suspended_at = ${on ? 'now()' : 'null'} where id = $1`, [
        a.workspaceId,
      ]);
    await suspend(true);
    try {
      expect(await take(1)).toEqual([]);
    } finally {
      await suspend(false);
    }
    expect(await take(1)).toHaveLength(1);
  });
});

describe('the worker', () => {
  it('runs a job once, inside its own workspace only', async () => {
    const seen: { n: number; own: number; foreign: number }[] = [];
    const kind = kindThat(async (job, { n }) => {
      await withWorkspace({ workspaceId: job.workspaceId, userId: null }, async (tx) => {
        const count = async (id: string) =>
          Number(
            (
              await tx.execute<{ c: string }>(
                sql`select count(*) c from jobs where workspace_id = ${id}`,
              )
            ).rows[0]!.c,
          );
        const other = job.workspaceId === a.workspaceId ? b : a;
        seen.push({
          n,
          own: await count(job.workspaceId),
          foreign: await count(other.workspaceId),
        });
      });
    });
    await add(a, kind, 1);
    await add(b, kind, 2);
    start(kind);
    await until(() => seen.length).toBe(2);
    expect(seen.sort((x, y) => x.n - y.n)).toEqual([
      { n: 1, own: 1, foreign: 0 },
      { n: 2, own: 1, foreign: 0 },
    ]);
    await until(async () => (await rowsOf(a))[0]!.finished_at).not.toBeNull();
    expect((await rowsOf(a))[0]).toMatchObject({ attempts: 1, taken_until: null, failed_at: null });
    expect(problems).toEqual([]);
  });

  it('runs two at a time, never more', async () => {
    let now = 0;
    let most = 0;
    let done = 0;
    const kind = kindThat(async () => {
      most = Math.max(most, (now += 1));
      await sleep(40);
      now -= 1;
      done += 1;
    });
    for (let n = 0; n < 8; n += 1) await add(a, kind, n);
    start(kind);
    await until(() => done).toBe(8);
    expect(most).toBe(2);
  });

  it('waits longer after each error, and gives up after the eighth', async () => {
    let runs = 0;
    const kind = kindThat(() => {
      runs += 1;
      return Promise.reject(new Error('GitHub is away'));
    });
    await add(a, kind);
    start(kind);
    const waits: number[] = [];
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      await until(async () => {
        const row = (await rowsOf(a))[0]!;
        return row.taken_until === null && row.attempts === attempt;
      }).toBe(true);
      const row = (await rowsOf(a))[0]!;
      if (attempt < 8) {
        expect(row.failed_at).toBeNull();
        waits.push(Math.round(row.wait / 10) * 10);
        await asOwner('update jobs set run_at = now() where id = $1', [row.id]);
      } else expect(row.failed_at).not.toBeNull();
    }
    expect(waits).toEqual([30, 90, 270, 810, 2430, 7290, 21870]);
    expect(runs).toBe(8);
    expect(problems.map((job) => job?.gaveUp)).toEqual([...Array<boolean>(7).fill(false), true]);
    expect(problems[0]).toMatchObject({ kind: kind.name, workspaceId: a.workspaceId, attempt: 1 });
  }, 60_000);

  it("waits when told to, which doesn't count as a try", async () => {
    let runs = 0;
    const kind = kindThat(() => {
      runs += 1;
      const later = new WaitUntil(new Date(Date.now() + 600_000));
      return runs === 1 ? Promise.reject(later) : Promise.resolve();
    });
    await add(a, kind);
    start(kind);
    await until(async () => Math.round((await rowsOf(a))[0]!.wait / 10)).toBe(60);
    expect((await rowsOf(a))[0]).toMatchObject({ attempts: 0, taken_until: null });
    expect(problems).toEqual([]);
    await asOwner('update jobs set run_at = now() where workspace_id = $1', [a.workspaceId]);
    await until(async () => (await rowsOf(a))[0]!.finished_at).not.toBeNull();
  });

  it("doesn't let a slow worker end a job that another has taken over", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let started = false;
    const kind = kindThat(async () => {
      started = true;
      await held;
      throw new Error('too late');
    });
    await add(a, kind);
    const stop = start(kind);
    await until(() => started).toBe(true);
    // Its 5 minutes are over, and another server takes the job.
    await asOwner(
      `update jobs set attempts = 2, taken_until = now() + interval '5 minutes' where workspace_id = $1`,
      [a.workspaceId],
    );
    release();
    await stop();
    expect((await rowsOf(a))[0]).toMatchObject({ attempts: 2, finished_at: null, failed_at: null });
    expect((await rowsOf(a))[0]!.taken_until).not.toBeNull();
  });

  it('stops cleanly: it ends what is running and takes nothing new', async () => {
    let ended = 0;
    const kind = kindThat(async () => {
      await sleep(150);
      ended += 1;
    });
    for (let n = 0; n < 6; n += 1) await add(a, kind, n);
    const stop = start(kind);
    await until(async () => (await rowsOf(a)).filter((row) => row.taken_until).length).toBe(2);
    await stop();
    const rows = await rowsOf(a);
    expect(rows.filter((row) => row.taken_until)).toHaveLength(0);
    expect(rows.filter((row) => row.finished_at)).toHaveLength(ended);
    expect(ended).toBeLessThan(6);
    await sleep(100);
    expect(ended).toBe(rows.filter((row) => row.finished_at).length);
  });

  it('fails a job it has no code for, without its payload in the report', async () => {
    await add(
      a,
      kindThat(async () => {}),
      4242,
    );
    start(kindThat(async () => {}));
    await until(() => problems.length).toBe(1);
    expect(JSON.stringify(problems)).not.toContain('4242');
  });
});

it('removes finished jobs after a week, and keeps failed ones', async () => {
  const kind = kindThat(async () => {});
  for (let n = 0; n < 4; n += 1) await add(a, kind, n);
  const ids = (await rowsOf(a)).map((row) => row.id);
  const set = (id: string, change: string) =>
    asOwner(`update jobs set ${change} where id = $1`, [id]);
  await set(ids[0]!, `finished_at = now() - interval '8 days'`);
  await set(ids[1]!, `finished_at = now() - interval '6 days'`);
  await set(ids[2]!, `failed_at = now() - interval '30 days'`);
  expect(await removeFinishedJobs()).toBe(1);
  expect((await rowsOf(a)).map((row) => row.id)).toEqual(ids.slice(1));
});
