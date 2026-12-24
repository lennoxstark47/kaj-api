import { beforeAll, describe, expect, it } from 'vitest';
import {
  addToWorkspace,
  asOwner,
  createPerson,
  createWorld,
  type Person,
  type World,
} from './helpers/world.js';

type Team = World & { second: Person };
/** A project that approves timesheets, with two managers and one issue. */
async function approving(): Promise<Team> {
  const world = await createWorld();
  const second = await createPerson('Second Manager');
  await addToWorkspace(world.workspaceId, second, 'member');
  const project = `${world.base}/projects/MED`;
  await world.manager.put(`${project}/members/${second.id}`, { role: 'manager' }).expect(200);
  await world.manager.patch(project, { timesheetApproval: true }).expect(200);
  await world.manager
    .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'A task' })
    .expect(201);
  return { ...world, second };
}

const week = '2026-12-14';
const sheet = (world: World, monday = week) => `${world.base}/projects/MED/timesheets/${monday}`;
const theirs = (world: World, person: Person, monday = week) =>
  `${sheet(world, monday)}/${person.id}`;
const log = (world: World, person: Person, workedOn: string, minutes = 60) =>
  person.post(`${world.base}/issues/MED-1/time`, { minutes, workedOn });
const status = async (world: World, person: Person, monday = week) => {
  const { body } = await person
    .get(`${world.base}/projects/MED/time?week=${monday}&person=me`)
    .expect(200);
  return body.people[0].sheet;
};

describe('a week', () => {
  it('goes from submitted to returned, corrected, approved and reopened', async () => {
    const one = await approving();
    const { developer, manager } = one;
    const entry = (await log(one, developer, '2026-12-15').expect(201)).body.entry.id;
    expect(await status(one, developer)).toMatchObject({ status: 'open', decidedBy: null });

    await developer.post(`${sheet(one)}/submit`).expect(204);
    await developer.post(`${sheet(one)}/submit`).expect(409);
    const mine = (await developer.get(`${one.base}/projects/MED/time`)).body.ownWeeks;
    expect(mine).toMatchObject([{ week, status: 'submitted', minutes: 60 }]);
    const waiting = (await manager.get(`${one.base}/projects/MED/time`)).body.waiting;
    expect(waiting).toEqual([{ week, count: 1 }]);

    await manager.post(`${theirs(one, developer)}/return`, { reason: '  ' }).expect(400);
    await manager
      .post(`${theirs(one, developer)}/return`, { reason: 'It was Wednesday' })
      .expect(204);
    expect(await status(one, developer)).toMatchObject({
      status: 'returned',
      reason: 'It was Wednesday',
      decidedBy: { name: 'Manager' },
    });

    await developer.patch(`${one.base}/time/${entry}`, { workedOn: '2026-12-16' }).expect(200);
    await developer.post(`${sheet(one)}/submit`).expect(204);
    expect(await status(one, developer)).toMatchObject({ status: 'submitted', reason: null });
    await one.second.post(`${theirs(one, developer)}/approve`).expect(204);
    expect(await status(one, developer)).toMatchObject({
      status: 'approved',
      decidedBy: { name: 'Second Manager' },
    });
    await developer.post(`${sheet(one)}/withdraw`).expect(409);
    await manager.post(`${theirs(one, developer)}/return`, { reason: 'Late' }).expect(409);

    await manager.post(`${theirs(one, developer)}/reopen`, { reason: 'Add Friday' }).expect(204);
    expect(await status(one, developer)).toMatchObject({ status: 'open', reason: 'Add Friday' });
    await log(one, developer, '2026-12-18').expect(201);

    const history = await asOwner(
      `select action, actor_id, new_value->>'reason' as reason from activity
       where workspace_id = $1 and action like 'timesheet.%' order by created_at`,
      [one.workspaceId],
    );
    expect(history.map((row) => [row.action, row.reason])).toEqual([
      ['timesheet.submitted', null],
      ['timesheet.returned', 'It was Wednesday'],
      ['timesheet.submitted', null],
      ['timesheet.approved', null],
      ['timesheet.reopened', 'Add Friday'],
    ]);
  });

  it('can be withdrawn until it is approved', async () => {
    const one = await approving();
    await one.developer.post(`${sheet(one)}/withdraw`).expect(409);
    await one.developer.post(`${sheet(one)}/submit`).expect(204);
    await log(one, one.developer, week).expect(409);
    await one.developer.post(`${sheet(one)}/withdraw`).expect(204);
    await log(one, one.developer, week).expect(201);
    await one.manager.post(`${theirs(one, one.developer)}/approve`).expect(409);
  });

  it('starts on a Monday, and not in the future', async () => {
    const one = await approving();
    await one.developer.post(`${sheet(one, '2026-12-15')}/submit`).expect(404);
    await one.developer.post(`${sheet(one, 'monday')}/submit`).expect(404);
    await one.developer.post(`${sheet(one, '2099-01-05')}/submit`).expect(409);
  });
});

describe('nobody decides about their own week', () => {
  it('not a manager and not an admin, but another of them can', async () => {
    const one = await approving();
    await one.admin.post(`${sheet(one)}/submit`).expect(204);
    await one.manager.post(`${sheet(one)}/submit`).expect(204);
    for (const person of [one.manager, one.admin]) {
      for (const [what, body] of [
        ['approve', {}],
        ['return', { reason: 'Mine' }],
        ['reopen', { reason: 'Mine' }],
      ] as const) {
        const { body: answer } = await person.post(`${theirs(one, person)}/${what}`, body);
        expect(answer.error.code, what).toBe('own_timesheet');
      }
      expect((await status(one, person)).status).toBe('submitted');
    }
    // Their own week isn't among those waiting for them.
    const { body } = await one.manager.get(`${one.base}/projects/MED/time`);
    expect(body.waiting).toEqual([{ week, count: 1 }]);
    expect(body.approvers.map((who: { name: string; manager: boolean }) => who)).toEqual([
      { id: one.admin.id, name: 'Admin', manager: false },
      { id: one.second.id, name: 'Second Manager', manager: true },
    ]);
    await one.second.post(`${theirs(one, one.manager)}/approve`).expect(204);
    await one.manager.post(`${theirs(one, one.admin)}/approve`).expect(204);
  });

  it('the database refuses it too', async () => {
    const one = await approving();
    await one.manager.post(`${sheet(one)}/submit`).expect(204);
    await expect(
      asOwner(
        `update timesheets set status = 'approved', decided_by = user_id where workspace_id = $1`,
        [one.workspaceId],
      ),
    ).rejects.toThrow(/timesheets_not_own/);
  });
});

describe('a locked week', () => {
  let one: Team;
  let inside: string;
  let outside: string;
  beforeAll(async () => {
    one = await approving();
    inside = (await log(one, one.developer, '2026-12-16').expect(201)).body.entry.id;
    outside = (await log(one, one.developer, '2026-12-09').expect(201)).body.entry.id;
    await one.developer.post(`${sheet(one)}/submit`).expect(204);
  });
  const minutes = async () =>
    (
      await asOwner(
        `select id, minutes, worked_on::text, note, removed_at from time_entries
         where workspace_id = $1 order by id`,
        [one.workspaceId],
      )
    ).map((row) => row);

  // Every route that changes time, by the person and by a manager.
  const attempts: [string, () => Promise<{ status: number; text: string }>][] = [
    ['adding', async () => log(one, one.developer, '2026-12-14')],
    ['adding on the Sunday', async () => log(one, one.developer, '2026-12-20')],
    ['changing', async () => one.developer.patch(`${one.base}/time/${inside}`, { minutes: 5 })],
    [
      'changing the note',
      async () => one.developer.patch(`${one.base}/time/${inside}`, { note: 'New' }),
    ],
    [
      'moving out',
      async () => one.developer.patch(`${one.base}/time/${inside}`, { workedOn: '2026-12-09' }),
    ],
    [
      'moving in',
      async () => one.developer.patch(`${one.base}/time/${outside}`, { workedOn: '2026-12-16' }),
    ],
    ['removing', async () => one.developer.delete(`${one.base}/time/${inside}`)],
    [
      'correcting as a manager',
      async () => one.manager.patch(`${one.base}/time/${inside}`, { minutes: 5 }),
    ],
    ['removing as a manager', async () => one.manager.delete(`${one.base}/time/${inside}`)],
    ['removing as an admin', async () => one.admin.delete(`${one.base}/time/${inside}`)],
  ];
  for (const state of ['submitted', 'approved']) {
    it(`refuses every change while ${state}`, async () => {
      if (state === 'approved') {
        await one.manager.post(`${theirs(one, one.developer)}/approve`).expect(204);
      }
      const before = await minutes();
      for (const [what, attempt] of attempts) {
        const { status: answer, text } = await attempt();
        expect(answer, what).toBe(409);
        expect(text, what).toContain(`The week of 14 December is ${state}`);
      }
      expect(await minutes()).toEqual(before);
      // Another week, and someone else's, stay open.
      await one.developer.patch(`${one.base}/time/${outside}`, { minutes: 70 }).expect(200);
      await one.developer.patch(`${one.base}/time/${outside}`, { minutes: 60 }).expect(200);
      await log(one, one.second, '2026-12-16').expect(201);
    });
  }

  it('opens when approval is turned off, and the record of approval stays', async () => {
    const settings = `${one.base}/projects/MED`;
    await one.manager.patch(settings, { timesheetApproval: false }).expect(200);
    await one.developer.post(`${sheet(one)}/submit`).expect(409);
    await one.manager.patch(settings, { timesheetApproval: true }).expect(200);
    expect((await status(one, one.developer)).status, 'nothing changed').toBe('approved');

    await one.manager.patch(settings, { timesheetApproval: false }).expect(200);
    await one.developer.patch(`${one.base}/time/${inside}`, { minutes: 5 }).expect(200);
    await one.manager.patch(settings, { timesheetApproval: true }).expect(200);
    // Its time is no longer what was approved.
    expect((await status(one, one.developer)).status).toBe('open');
    const [kept] = await asOwner(
      `select count(*)::int as n from activity where workspace_id = $1 and action = 'timesheet.approved'`,
      [one.workspaceId],
    );
    expect(kept!.n).toBe(1);
  });
});

describe('at the same moment', () => {
  /** Holds the lock of a week, so that what is sent waits, in the order it was sent. */
  async function inOrder(world: World, person: Person, sent: (() => PromiseLike<unknown>)[]) {
    const { Client } = (await import('pg')).default;
    const { inject } = await import('vitest');
    const holder = new Client({ connectionString: inject('db').owner });
    await holder.connect();
    const key = `week:${world.projectId}:${person.id}:${week}`;
    await holder.query('begin');
    await holder.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
    const waiting = async () =>
      Number(
        (
          await holder.query<{ n: string }>(
            `select count(*) n from pg_locks, (select hashtextextended($1, 0) h) k
             where locktype = 'advisory' and not granted
               and classid::bigint = (h >> 32) & 4294967295 and objid::bigint = h & 4294967295`,
            [key],
          )
        ).rows[0]!.n,
      );
    const answers: Promise<unknown>[] = [];
    for (const [index, send] of sent.entries()) {
      answers.push(Promise.resolve(send()));
      await expect.poll(waiting, { interval: 5 }).toBe(index + 1);
    }
    await holder.query('commit');
    await holder.end();
    return (await Promise.all(answers)).map((answer) => (answer as { status: number }).status);
  }

  it('time added while a week is submitted or approved gets in before it, or not at all', async () => {
    const one = await approving();
    const { developer, manager } = one;
    const add = () => log(one, developer, week).then((r) => r);
    const submit = () => developer.post(`${sheet(one)}/submit`).then((r) => r);
    const withdraw = () => developer.post(`${sheet(one)}/withdraw`).then((r) => r);
    const approve = () => manager.post(`${theirs(one, developer)}/approve`).then((r) => r);
    expect(await inOrder(one, developer, [add, submit])).toEqual([201, 204]);
    await developer.post(`${sheet(one)}/withdraw`).expect(204);
    expect(await inOrder(one, developer, [submit, add])).toEqual([204, 409]);
    // Submitted now. The approval and the entry arrive together.
    expect(await inOrder(one, developer, [add, approve])).toEqual([409, 204]);
    await manager.post(`${theirs(one, developer)}/reopen`, { reason: 'Again' }).expect(204);
    await developer.post(`${sheet(one)}/submit`).expect(204);
    expect(await inOrder(one, developer, [approve, add])).toEqual([204, 409]);
    await manager.post(`${theirs(one, developer)}/reopen`, { reason: 'Again' }).expect(204);
    await developer.post(`${sheet(one)}/submit`).expect(204);
    // Taken back just before the approval: what is approved is never an open week.
    expect(await inOrder(one, developer, [withdraw, add, approve])).toEqual([204, 201, 409]);
    await developer.post(`${sheet(one)}/submit`).expect(204);
    expect(await inOrder(one, developer, [approve, withdraw])).toEqual([204, 409]);
  });

  it('many at once leave nothing logged after the week was submitted', async () => {
    const one = await approving();
    const answers = await Promise.all([
      ...Array.from({ length: 12 }, () => log(one, one.developer, week).then((r) => r.status)),
      one.developer.post(`${sheet(one)}/submit`).then((r) => r.status),
      ...Array.from({ length: 12 }, () => log(one, one.developer, week).then((r) => r.status)),
    ]);
    const [found] = await asOwner(
      `select count(*)::int as entries, bool_and(e.created_at <= t.submitted_at + interval '1 ms') as before
       from time_entries e join timesheets t on t.user_id = e.user_id and t.workspace_id = e.workspace_id
       where e.workspace_id = $1`,
      [one.workspaceId],
    );
    const added = answers.filter((answer) => answer === 201).length;
    expect(found!.entries).toBe(added);
    if (added > 0) expect(found!.before).toBe(true);
    expect(answers.every((answer) => [201, 204, 409].includes(answer))).toBe(true);
  });

  it('two entries moved between the same two weeks never wait for each other', async () => {
    const one = await approving();
    const ids = await Promise.all(
      ['2026-12-07', '2026-12-14'].map(
        async (day) => (await log(one, one.developer, day)).body.entry.id as string,
      ),
    );
    for (let round = 0; round < 10; round += 1) {
      const [first, second] =
        round % 2 ? ['2026-12-07', '2026-12-14'] : ['2026-12-14', '2026-12-07'];
      const answers = await Promise.all([
        one.developer.patch(`${one.base}/time/${ids[0]}`, { workedOn: first }),
        one.developer.patch(`${one.base}/time/${ids[1]}`, { workedOn: second }),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    }
  });
});
