import { readdir, readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { claudeOf } from './helpers/claude.js';
import {
  addToWorkspace,
  asOwner,
  createPerson,
  createWorld,
  type Person,
  type World,
} from './helpers/world.js';

const day = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** A second developer, whose time the first one may or may not see. */
async function withColleague() {
  const world = await createWorld();
  const colleague = await createPerson('Colleague');
  await addToWorkspace(world.workspaceId, colleague, 'member');
  await world.manager
    .put(`${world.base}/projects/MED/members/${colleague.id}`, { role: 'developer' })
    .expect(200);
  await world.manager
    .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'A task' })
    .expect(201);
  return { ...world, colleague };
}
type Team = Awaited<ReturnType<typeof withColleague>>;

const log = async (world: World, person: Person, body: object = {}) => {
  const answer = await person
    .post(`${world.base}/issues/MED-1/time`, { minutes: 60, ...body })
    .expect(201);
  return answer.body.entry.id as string;
};
const share = (world: World, timeShared: boolean) =>
  world.manager.patch(`${world.base}/projects/MED`, { timeShared }).expect(200);

/** Every place where time could appear, for one person. */
async function everythingSeen(world: World, person: Person) {
  const claude = await claudeOf(person, world);
  const pages = await Promise.all(
    [
      '/',
      '/projects',
      '/projects/MED',
      '/projects/MED/board',
      '/projects/MED/backlog',
      '/projects/MED/time',
      '/projects/MED/time.csv?from=2020-01-01&to=2020-12-31',
      `/projects/MED/time.csv?from=${day(-30)}&to=${day()}`,
      '/projects/MED/activity?limit=200',
      '/projects/MED/activity?change=time',
      '/projects/MED/activity?by=claude',
      '/claude-changes',
      '/projects/MED/reports/current',
      '/issues',
      '/issues/MED-1',
      '/issues/MED-1/activity?show=history',
      '/issues/MED-1/activity',
    ].map(async (path) => {
      const { body, text } = await person.get(`${world.base}${path}`);
      return `${path} ${JSON.stringify(body)} ${text}`;
    }),
  );
  const tools = await Promise.all(
    (
      [
        ['get_workspace', {}],
        ['get_project', { project: 'MED' }],
        ['get_issue', { key: 'MED-1', include_history: true }],
        ['list_activity', { limit: 100 }],
        ['list_activity', { project: 'MED', limit: 100 }],
        ['list_activity', { issue: 'MED-1', limit: 100 }],
        ['search_issues', { project: 'MED' }],
        ['list_time', { limit: 100 }],
        ['list_time', { project: 'MED', group_by: 'person', limit: 100 }],
        ['list_time', { issue: 'MED-1', group_by: 'day', limit: 100 }],
        ['get_report', { project: 'MED' }],
      ] as const
    ).map(async ([name, input]) => JSON.stringify(await claude.use(name, input))),
  );
  return { all: [...pages, ...tools].join('\n'), tools: tools.join('\n') };
}

/** Which of these entries a person can find anywhere. Each has a note that nothing else has. */
async function finds(world: World, person: Person, entries: Record<string, string>) {
  const { all, tools } = await everythingSeen(world, person);
  return Object.entries(entries)
    .filter(([note, id]) => all.includes(id) || all.includes(note) || tools.includes(note))
    .map(([note]) => note);
}

describe('who can see time', () => {
  let team: Team;
  const entries: Record<string, string> = {};
  const add = async (person: Person, note: string) => {
    const id = await log(team, person, { note: 'first words' });
    // Changed as well, so the note is in history too.
    await person.patch(`${team.base}/time/${id}`, { note }).expect(200);
    entries[note] = id;
  };
  const seenBy = {
    admin: () => finds(team, team.admin, entries),
    manager: () => finds(team, team.manager, entries),
    developer: () => finds(team, team.developer, entries),
    colleague: () => finds(team, team.colleague, entries),
    viewer: () => finds(team, team.viewer, entries),
    member: () => finds(team, team.member, entries),
  };
  const seen = async () =>
    Object.fromEntries(
      await Promise.all(Object.entries(seenBy).map(async ([who, find]) => [who, await find()])),
    ) as Record<keyof typeof seenBy, string[]>;

  beforeAll(async () => {
    team = await withColleague();
  });

  it('follows the setting as it is turned on, off and on again', async () => {
    // Off, as every project starts.
    await add(team.developer, 'dev-before');
    await add(team.colleague, 'col-before');
    await add(team.manager, 'man-before');
    const before = ['dev-before', 'col-before', 'man-before'];
    expect(await seen(), 'off').toEqual({
      admin: before,
      manager: before,
      developer: ['dev-before'],
      colleague: ['col-before'],
      viewer: [],
      member: [],
    });

    // On partway: what came before stays private.
    await share(team, true);
    await add(team.developer, 'dev-shared');
    await add(team.colleague, 'col-shared');
    const all = [...before, 'dev-shared', 'col-shared'];
    expect(await seen(), 'on').toEqual({
      admin: all,
      manager: all,
      developer: ['dev-before', 'dev-shared', 'col-shared'],
      colleague: ['col-before', 'dev-shared', 'col-shared'],
      viewer: [],
      member: [],
    });

    // A correction made while time is shared doesn't open an entry from before.
    await team.colleague
      .patch(`${team.base}/time/${entries['col-before']}`, { minutes: 75 })
      .expect(200);
    expect(await seenBy.developer()).not.toContain('col-before');

    // Off again: private at once, including what was shared.
    await share(team, false);
    expect(await seenBy.developer(), 'off again').toEqual(['dev-before', 'dev-shared']);
    expect(await seenBy.colleague(), 'off again').toEqual(['col-before', 'col-shared']);

    // On again: a new start, so the first shared time stays private.
    await share(team, true);
    await add(team.colleague, 'col-again');
    expect(await seenBy.developer(), 'on again').toEqual(['dev-before', 'dev-shared', 'col-again']);
    expect(await seenBy.manager()).toHaveLength(6);
    expect(await seenBy.viewer()).toEqual([]);
  });

  it('looks missing when you try to change an entry you may not see', async () => {
    await share(team, false);
    const path = `${team.base}/time/${entries['col-before']}`;
    await team.developer.patch(path, { minutes: 5 }).expect(404);
    await team.viewer.delete(path).expect(404);
    await share(team, true);
    await team.developer.patch(path, { minutes: 5 }).expect(404);
    const shared = await log(team, team.colleague);
    // They can see this one, so the answer says that they may not change it.
    await team.developer.patch(`${team.base}/time/${shared}`, { minutes: 5 }).expect(403);
    await team.developer.delete(`${team.base}/time/${shared}`).expect(403);
  });

  it('never shows through what changed last', async () => {
    const one = await withColleague();
    const last = async (person: Person) => {
      const project = (await person.get(`${one.base}/projects`)).body[0].lastChange;
      const issue = (await person.get(`${one.base}/issues/MED-1`)).body;
      return [project.action, issue.lastChange.by.name, issue.version, issue.updatedAt];
    };
    const before = await last(one.viewer);
    await log(one, one.colleague);
    expect(await last(one.viewer)).toEqual(before);
    expect((await last(one.developer))[1]).toBe('Manager');
  });

  it('gives a developer the total on an issue, and names only whose time they may see', async () => {
    const one = await withColleague();
    await log(one, one.developer, { minutes: 30 });
    await log(one, one.colleague, { minutes: 90 });
    const subtask = await one.manager
      .post(`${one.base}/issues`, {
        project: 'MED',
        type: 'subtask',
        title: 'Step',
        parent: 'MED-1',
      })
      .expect(201);
    await one.colleague
      .post(`${one.base}/issues/${subtask.body.key}/time`, { minutes: 15 })
      .expect(201);
    const time = async (person: Person) =>
      (await person.get(`${one.base}/issues/MED-1`).expect(200)).body.time;
    expect(await time(one.developer)).toEqual({
      minutes: 135,
      onSubtasks: 15,
      people: [{ id: one.developer.id, name: 'Developer', minutes: 30 }],
      others: 105,
    });
    expect(await time(one.manager)).toMatchObject({
      minutes: 135,
      people: [
        { name: 'Colleague', minutes: 105 },
        { name: 'Developer', minutes: 30 },
      ],
      others: 0,
    });
    expect(await time(one.viewer)).toBeNull();
    const claude = await claudeOf(one.viewer, one);
    expect((await claude.ok('get_issue', { key: 'MED-1' })).logged_minutes).toBeNull();
  });

  it('reads the tables only where the rule is applied', async () => {
    const allowed = ['time-access.ts', 'time.ts', 'timesheets.ts', 'reports.ts'];
    // An export has all of a project. It is only for admins, who see everyone's time anyway.
    for (const file of ['kinds', 'read', 'shape', 'translate'])
      allowed.push(`project-moves/${file}.ts`);
    for (const dir of ['src/services', 'src/http', 'src/mcp']) {
      for (const file of await readdir(dir, { recursive: true })) {
        if (!file.endsWith('.ts') || allowed.includes(file)) continue;
        const code = await readFile(`${dir}/${file}`, 'utf8');
        expect(/\btimeEntries\b|\btime_entries\b/.test(code), file).toBe(false);
      }
    }
  });
});

describe('logging time', () => {
  let team: Team;
  beforeAll(async () => {
    team = await withColleague();
    await team.manager
      .patch(`${team.base}/issues/MED-1`, { version: 1, estimateMinutes: 720 })
      .expect(200);
  });
  const history = async (id: string) =>
    asOwner(
      `select action, field, actor_id = $2 as own, old_value->>'value' as old, new_value->>'value' as new
       from activity where coalesce(new_value->>'entryId', old_value->>'entryId') = $1 order by created_at, field`,
      [id, team.developer.id],
    );

  it('says what is logged now against the estimate', async () => {
    const { body } = await team.developer
      .post(`${team.base}/issues/MED-1/time`, { minutes: 90, note: '  Pairing ' })
      .expect(201);
    expect(body.logged).toEqual({ minutes: 90, estimateMinutes: 720 });
    expect(body.entry).toMatchObject({ minutes: 90, note: 'Pairing', own: true, workedOn: day() });
  });

  it.each([
    ['nothing', { minutes: 0 }, 'minutes'],
    ['more than a day', { minutes: 1441 }, 'minutes'],
    ['part of a minute', { minutes: 1.5 }, 'minutes'],
    ['a day that is no day', { minutes: 5, workedOn: '2026-02-30' }, 'workedOn'],
    ['a year nobody means', { minutes: 5, workedOn: '0000-01-01' }, 'workedOn'],
    ['the future', { minutes: 5, workedOn: day(2) }, 'workedOn'],
  ])('refuses %s', async (_what, body, field) => {
    const { body: answer } = await team.developer
      .post(`${team.base}/issues/MED-1/time`, body)
      .expect(400);
    expect(answer.error.details.fields).toHaveProperty(field);
  });

  it('decides what the future is in the time zone of the workspace', async () => {
    const one = await withColleague();
    const zone = 'Pacific/Kiritimati'; // Fourteen hours ahead.
    await asOwner('update workspaces set time_zone = $1 where id = $2', [zone, one.workspaceId]);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());
    const next = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
    const path = `${one.base}/issues/MED-1/time`;
    await one.developer.post(path, { minutes: 5, workedOn: today }).expect(201);
    await one.developer.post(path, { minutes: 5, workedOn: next }).expect(400);
  });

  it('keeps every correction in history, and who made it', async () => {
    const id = await log(team, team.developer, { workedOn: day(-1) });
    const path = `${team.base}/time/${id}`;
    await team.developer.patch(path, { minutes: 45, note: 'Shorter' }).expect(200);
    await team.developer.patch(path, { minutes: 45 }).expect(200);
    await team.manager.patch(path, { workedOn: day(-2) }).expect(200);
    await team.manager.delete(path).expect(204);
    await team.manager.delete(path).expect(204);
    await team.developer.patch(path, { minutes: 5 }).expect(404);
    expect(await history(id)).toEqual([
      { action: 'time.logged', field: null, own: true, old: null, new: null },
      { action: 'time.changed', field: 'minutes', own: true, old: '60', new: '45' },
      { action: 'time.changed', field: 'note', own: true, old: '', new: 'Shorter' },
      { action: 'time.changed', field: 'workedOn', own: false, old: day(-1), new: day(-2) },
      { action: 'time.removed', field: null, own: false, old: null, new: null },
    ]);
    const [row] = await asOwner('select removed_at, updated_by from time_entries where id = $1', [
      id,
    ]);
    expect(row).toMatchObject({ updated_by: team.manager.id, removed_at: expect.any(Date) });
  });

  it('is no longer possible for someone who became a viewer or left', async () => {
    const one = await withColleague();
    const id = await log(one, one.colleague);
    const member = `${one.base}/projects/MED/members/${one.colleague.id}`;
    await one.manager.put(member, { role: 'viewer' }).expect(200);
    await one.colleague.post(`${one.base}/issues/MED-1/time`, { minutes: 5 }).expect(403);
    await one.colleague.patch(`${one.base}/time/${id}`, { minutes: 5 }).expect(403);
    await one.colleague.get(`${one.base}/projects/MED/time`).expect(403);
    await one.manager.delete(member).expect(204);
    await one.colleague.patch(`${one.base}/time/${id}`, { minutes: 5 }).expect(404);
    // Their time still counts.
    const { body } = await one.manager.get(`${one.base}/projects/MED/time`).expect(200);
    expect(
      body.people.find((row: { person: { name: string } }) => row.person.name === 'Colleague'),
    ).toMatchObject({ minutes: 60 });
  });

  it('is refused on an archived issue', async () => {
    const one = await withColleague();
    const id = await log(one, one.developer);
    await one.developer.post(`${one.base}/issues/MED-1/archive`).expect(200);
    await one.developer.post(`${one.base}/issues/MED-1/time`, { minutes: 5 }).expect(409);
    await one.developer.delete(`${one.base}/time/${id}`).expect(409);
  });

  it('shows in history as minutes and a day, for Claude too', async () => {
    const one = await withColleague();
    const claude = await claudeOf(one.developer, one);
    const id = await log(one, one.developer, { minutes: 90 });
    await one.developer.patch(`${one.base}/time/${id}`, { minutes: 30 }).expect(200);
    const { changes } = await claude.ok('list_activity', { issue: 'MED-1', limit: 2 });
    expect(changes).toMatchObject([
      { action: 'time.changed', field: 'minutes', old: 90, new: 30, person: 'Developer' },
      { action: 'time.logged', old: null, new: `90 minutes on ${day()}`, person: 'Developer' },
    ]);
  });
});

describe('a week', () => {
  it('adds up by person, issue and day', async () => {
    const team = await withColleague();
    await team.developer
      .post(`${team.base}/issues`, { project: 'MED', type: 'bug', title: 'Second' })
      .expect(201);
    const at = async (person: Person, key: string, workedOn: string, minutes: number) =>
      person.post(`${team.base}/issues/${key}/time`, { workedOn, minutes }).expect(201);
    await at(team.developer, 'MED-1', '2026-12-14', 60);
    await at(team.developer, 'MED-1', '2026-12-14', 30);
    await at(team.developer, 'MED-2', '2026-12-16', 120);
    await at(team.colleague, 'MED-1', '2026-12-20', 45);
    await at(team.colleague, 'MED-1', '2026-12-21', 480);
    const read = async (person: Person, query = '') =>
      (await person.get(`${team.base}/projects/MED/time?week=2026-12-17${query}`).expect(200)).body;

    const all = await read(team.manager);
    expect(all).toMatchObject({
      week: '2026-12-14',
      sees: 'all',
      approval: false,
      days: [90, 0, 120, 0, 0, 0, 45],
      minutes: 255,
    });
    expect(
      all.people.map((row: { person: { name: string }; minutes: number }) => [
        row.person.name,
        row.minutes,
      ]),
    ).toEqual([
      ['Manager', 0],
      ['Colleague', 45],
      ['Developer', 210],
    ]);
    expect(all.people[2].issues).toEqual([
      expect.objectContaining({ key: 'MED-1', days: [90, 0, 0, 0, 0, 0, 0], minutes: 90 }),
      expect.objectContaining({ key: 'MED-2', days: [0, 0, 120, 0, 0, 0, 0], minutes: 120 }),
    ]);
    const own = await read(team.developer);
    expect(own).toMatchObject({ sees: 'own', minutes: 210 });
    expect(own.people).toHaveLength(1);
    expect((await read(team.manager, `&person=${team.colleague.id}`)).minutes).toBe(45);
    expect((await read(team.developer, `&person=${team.colleague.id}`)).minutes).toBe(0);
  });
});

describe('the time settings', () => {
  it('are for project managers, and everyone else in the project gets a notice', async () => {
    const one = await withColleague();
    const path = `${one.base}/projects/MED`;
    await one.developer.patch(path, { timeShared: true }).expect(403);
    await one.viewer.patch(path, { timesheetApproval: true }).expect(403);
    const notice = async (person: Person) => (await person.get(path).expect(200)).body.timeNotice;
    expect(await notice(one.developer)).toBeNull();
    await one.manager.patch(path, { timeShared: true, timesheetApproval: true }).expect(200);
    for (const person of [one.developer, one.viewer, one.colleague]) {
      const { by, changed } = await notice(person);
      expect(by).toBe('Manager');
      expect(changed.sort()).toEqual(['timeShared', 'timesheetApproval']);
    }
    expect(await notice(one.manager)).toBeNull();
    const late = await createPerson('Late');
    await addToWorkspace(one.workspaceId, late, 'member');
    await one.manager.put(`${path}/members/${late.id}`, { role: 'developer' }).expect(200);
    expect(await notice(late)).toBeNull();
    // The same settings again change nothing, so the start of sharing stays.
    const { sharedFrom } = (await one.manager.get(path)).body.time;
    await one.manager.patch(path, { timeShared: true }).expect(200);
    expect((await one.manager.get(path)).body.time).toEqual({ sharedFrom, approval: true });
  });
});

describe('the CSV export', () => {
  it('makes text that starts like a formula safe, and keeps Bangla', async () => {
    const one = await withColleague();
    await one.manager
      .patch(`${one.base}/issues/MED-1`, { version: 1, title: '=HYPERLINK("http://x","y")' })
      .expect(200);
    for (const note of ['+1', '-1', '@SUM(A1)', ' =1+1', 'আজ, "শেষ"\nline two', 'plain']) {
      await log(one, one.developer, { minutes: 50, note });
    }
    const { text, headers } = await one.manager
      .get(`${one.base}/projects/MED/time.csv?from=${day(-1)}&to=${day()}`)
      .expect(200);
    expect(headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(headers['content-disposition']).toMatch(/^attachment; filename="MED time/);
    expect(text.startsWith('\uFEFFDate,Person,Issue,Title,Hours,')).toBe(true);
    expect(text).toContain(`"'=HYPERLINK(""http://x"",""y"")"`);
    for (const safe of [`,'+1,`, `,'-1,`, `,'@SUM(A1),`, `,'=1+1,`, ',plain,', ',0.83,']) {
      expect(text).toContain(safe);
    }
    expect(text).toContain('"আজ, ""শেষ""\nline two"');
    expect(text).toContain('Approval is off');
  });
  it('covers a year at most, in the right order', async () => {
    const one = await createWorld();
    const path = `${one.base}/projects/MED/time.csv`;
    await one.manager.get(`${path}?from=2026-02-01&to=2026-01-01`).expect(400);
    await one.manager.get(`${path}?from=2020-01-01&to=2026-01-01`).expect(400);
    await one.manager.get(path).expect(400);
  });
});
