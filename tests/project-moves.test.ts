import { crc32, deflateRawSync } from 'node:zlib';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { partBytes } from '../src/services/files/shown.js';
import { fileStorage, useStorage } from '../src/services/files/storage.js';
import { notExported, shape, tableNames } from '../src/services/project-moves/shape.js';
import { newIds } from '../src/services/project-moves/translate.js';
import { forgetOldImports } from '../src/services/project-moves/imports.js';
import { readZip, writeZip, type Entry } from '../src/services/project-moves/zip.js';
import { claudeOf } from './helpers/claude.js';
import {
  connectGithub,
  runJobs,
  sharedGithub,
  useRepository,
  waitingJobs,
} from './helpers/github.js';
import {
  addToWorkspace,
  asOwner,
  createPerson,
  createWorld,
  emailsTo,
  type Person,
  type World,
} from './helpers/world.js';

/* A project that has something of everything is moved from one workspace to another. */

type Row = Record<string, unknown>;
type Contents = {
  kaj: string;
  version: number;
  people: { id: string; name: string; email: string }[];
  tables: Record<string, Row[]>;
};
type Preview = {
  id: string;
  state: string;
  problem: string | null;
  project: string | null;
  preview: {
    keyTaken: boolean;
    counts: Record<string, number>;
    files: { count: number; leftOut: number };
    people: {
      id: string;
      name: string;
      email: string;
      issues: number;
      suggested: { id: string; placeholder: boolean } | null;
    }[];
  };
};

const binary = (person: Person, path: string) =>
  person
    .get(path)
    .buffer(true)
    .parse((res, done) => {
      const all: Buffer[] = [];
      res.on('data', (chunk: Buffer) => all.push(chunk));
      res.on('end', () => done(null, Buffer.concat(all)));
    });
const exported = async (world: World, key = 'MED', query = '') => {
  const { body, headers } = await binary(
    world.admin,
    `${world.base}/projects/${key}/export${query}`,
  ).expect(200);
  expect(headers['content-length']).toBe(String((body as Buffer).length));
  return body as Buffer;
};
const contentsOf = (zip: Buffer) =>
  JSON.parse(strFromU8(unzipSync(zip)['project.json']!)) as Contents;

/** The same file with something else in it, with sums that are right. */
async function altered(zip: Buffer, change: (contents: Contents) => void) {
  const files = unzipSync(zip);
  const contents = contentsOf(zip);
  change(contents);
  const json = Buffer.from(JSON.stringify(contents));
  async function* entries(): AsyncGenerator<Entry> {
    await Promise.resolve();
    yield {
      name: 'project.json',
      bytes: deflateRawSync(json),
      expanded: json.length,
      crc: crc32(json),
    };
    for (const [name, bytes] of Object.entries(files)) {
      if (name !== 'project.json') yield { name, bytes };
    }
  }
  const all: Uint8Array[] = [];
  for await (const chunk of writeZip(entries())) all.push(chunk);
  return Buffer.concat(all);
}

async function send(world: World, file: Uint8Array, person = world.admin) {
  const path = `${world.base}/project-imports`;
  const { body } = await person.post(path, { bytes: file.length }).expect(201);
  const { id, parts } = body as { id: string; parts: number };
  for (let part = 1; ; part += 1) {
    const slice = file.subarray((part - 1) * partBytes, part * partBytes);
    const answer = await person.sendPart(`${path}/${id}/parts/${part}`, slice).expect(200);
    if (part === parts) return answer.body as Preview;
  }
}
async function finish(world: World, id: string, body: object) {
  await world.admin.post(`${world.base}/project-imports/${id}/import`, body).expect(200);
  await runJobs(world);
  return (await world.admin.get(`${world.base}/project-imports/${id}`).expect(200)).body as Preview;
}
const importInto = async (world: World, file: Buffer, body: object = {}) =>
  finish(world, (await send(world, file)).id, { name: 'Medicine', key: 'MOV', ...body });

const picture = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(300, 7)]);
/** A ZIP in a ZIP, larger than one part. Its own marks must not confuse anyone. */
const archive = Buffer.from(
  zipSync(
    { 'a.txt': new Uint8Array(partBytes + 100).map((_, at) => (at * 7919) % 251) },
    { level: 0 },
  ),
);

let world: World;
let file: Buffer;
let contents: Contents;
let pictureId: string;

async function attach(name: string, bytes: Buffer, issue: string) {
  const { body } = await world.developer
    .post(`${world.base}/projects/MED/attachments`, { name, bytes: bytes.length, issue })
    .expect(201);
  const { id, parts } = body as { id: string; parts: number };
  for (let part = 1; part <= parts; part += 1) {
    await world.developer
      .sendPart(
        `${world.base}/attachments/${id}/parts/${part}`,
        bytes.subarray((part - 1) * partBytes, part * partBytes),
      )
      .expect(200);
  }
  return id;
}

beforeAll(async () => {
  world = await createWorld();
  const { base, manager, developer } = world;
  const project = `${base}/projects/MED`;
  const post = async (person: Person, path: string, body: object) =>
    (await person.post(path, body).expect(201)).body as Row & { id: string; key: string };
  const issue = (fields: object) =>
    post(developer, `${base}/issues`, { project: 'MED', type: 'task', title: 'A task', ...fields });

  const github = await sharedGithub();
  const { repository } = await useRepository(github, world);
  const epic = await issue({ type: 'epic', title: 'Orders' });
  const sprint = await post(manager, `${project}/sprints`, { name: 'Sprint 1' });
  const story = await issue({
    type: 'story',
    title: 'Refunds',
    parent: epic.key,
    labels: ['api', 'web'],
    assigneeId: developer.id,
    sprintId: sprint.id,
    points: 5,
    dueOn: '2027-01-10',
  });
  await asOwner('update issues set points = 4 where project_id = $1 and number = 2', [
    world.projectId,
  ]);
  await issue({ type: 'subtask', title: 'Write it', parent: story.key });
  await manager
    .post(`${base}/sprints/${sprint.id}/start`, { startsOn: '2026-12-28', endsOn: '2027-01-08' })
    .expect(200);
  pictureId = await attach('screen.png', picture, story.key);
  await attach('archive.zip', archive, story.key);
  await developer
    .post(`${base}/issues/${story.key}/comments`, {
      body: `See ![screen](kajfile:${pictureId}), MED-1 and https://example.com/MED-1`,
    })
    .expect(201);
  const secret = await post(developer, `${base}/issues/${story.key}/comments`, {
    body: 'Deleted words',
  });
  await developer.delete(`${base}/comments/${secret.id}`).expect(204);
  const claude = await claudeOf(developer, world);
  await claude.ok('add_comment', { key: story.key, body: 'Done by Claude' });
  await claude.ok('log_time', { key: story.key, minutes: 45 });
  await developer.post(`${base}/issues/${story.key}/time`, { minutes: 30, workedOn: '2026-12-28' });
  const { body: flow } = await manager.get(`${project}/workflow`).expect(200);
  const [todo, doing] = flow.statuses as { id: string }[];
  await manager
    .post(`${project}/rules`, {
      name: 'Give it to the developer',
      trigger: { kind: 'status', from: todo!.id, to: doing!.id },
      conditions: [{ field: 'assignee', is: 'is_not', value: manager.id }],
      actions: [
        { kind: 'assign', to: developer.id },
        { kind: 'comment', body: 'As in MED-1' },
      ],
      enabled: true,
    })
    .expect(201);
  await manager.patch(project, { timesheetApproval: true }).expect(200);
  const week = `${project}/timesheets/2026-12-28`;
  await developer.post(`${week}/submit`).expect(204);
  await manager.post(`${week}/${developer.id}/approve`).expect(204);
  await manager
    .put(`${project}/workflow`, {
      settingsVersion: flow.settingsVersion,
      workflow: 'restricted',
      moves: [
        {
          fromStatusId: todo!.id,
          toStatusId: doing!.id,
          who: 'assignee',
          requiredFields: ['points'],
        },
      ],
    })
    .expect(200);
  github.open(repository, { title: `${story.key} Refunds` });
  await runJobs(world);
  await asOwner(
    `insert into pull_request_tries (workspace_id, pull_request_id, commit, result, happened_at)
     select workspace_id, id, head_commit, 'passed', now() from pull_requests where workspace_id = $1
     on conflict do nothing`,
    [world.workspaceId],
  );
  file = await exported(world);
  contents = contentsOf(file);
});
afterEach(() => useStorage(undefined));

/** With people by their address, and every other id as "idOf" says, so that two projects can be compared. */
function comparable({ tables, people }: Contents, idOf = (id: string) => id) {
  const emailOf = new Map(people.map((person) => [person.id, person.email]));
  const text = JSON.stringify(tables).replace(
    /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?!@)/g,
    (id) => emailOf.get(id) ?? idOf(id),
  );
  return JSON.parse(text) as Record<string, Row[]>;
}
/** Rows made at the same moment have no order of their own. */
const sorted = (all: Record<string, unknown[]>) =>
  Object.fromEntries(
    Object.entries(all).map(([name, rows]) => [
      name,
      rows.map((row) => JSON.stringify(row)).sort(),
    ]),
  );

describe('what a project file has', () => {
  it('names every table and column of the database, or says why not', async () => {
    const columns = await asOwner<{ table: string; column: string }>(
      `select c.relname as table, a.attname as column from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attnum > 0
         and not a.attisdropped`,
    );
    const found = new Set(columns.map((one) => one.table));
    expect([...found].sort()).toEqual([...tableNames, ...Object.keys(notExported)].sort());
    for (const name of tableNames) {
      const inDatabase = columns.filter((one) => one.table === name).map((one) => one.column);
      expect(Object.keys(shape[name].columns).sort(), name).toEqual(inDatabase.sort());
    }
  });

  it('has something of everything that this test moves', () => {
    const empty = tableNames.filter((name) => contents.tables[name]!.length === 0);
    expect(empty).toEqual([]);
  });

  it('has no password, token, connection or deleted words', async () => {
    const text = JSON.stringify(contents);
    const secrets = await asOwner<{ secret: string }>(
      `select password_hash as secret from users union select token_hash from access_tokens
       union select installation_id::text from github_installations where workspace_id = $1`,
      [world.workspaceId],
    );
    for (const { secret } of secrets) expect(text).not.toContain(`"${secret}"`);
    expect(text).not.toContain('installation_id":' + '1');
    expect(text).not.toContain('Deleted words');
    expect(text).not.toContain(world.slug);
  });

  it('opens in any ZIP program, with the attachments as they were', () => {
    const files = unzipSync(file);
    expect(Buffer.from(files[`files/${pictureId}`]!).equals(picture)).toBe(true);
  });

  it('is recorded in the history of the project', async () => {
    const rows = await asOwner(
      `select 1 from activity where action = 'project.exported' and project_id = $1`,
      [world.projectId],
    );
    expect(rows.length).toBeGreaterThan(0);
  });
});

describe('moving a project', () => {
  let other: World;
  let done: Preview;
  beforeAll(async () => {
    other = await createWorld();
    const preview = await send(other, file);
    expect(preview).toMatchObject({ state: 'ready', problem: null });
    expect(preview.preview).toMatchObject({
      keyTaken: true,
      counts: { issues: 3, comments: 2, sprints: 1, timeEntries: 2, rules: 1, pullRequests: 1 },
      files: { leftOut: 0 },
    });
    expect(preview.preview.people.map((one) => one.suggested)).toEqual(
      preview.preview.people.map(() => null),
    );
    done = await finish(other, preview.id, { name: 'Moved', key: 'MOV' });
  });

  it('keeps everything, and an export of the new one says the same', async () => {
    expect(done).toMatchObject({ state: 'done', project: 'MOV', problem: null });
    const again = contentsOf(await exported(other, 'MOV'));
    const before = comparable(contents, newIds(done.id));
    const after = comparable(again);
    // The admin who imported it runs it, and it has one more line of history.
    after.project_members = after.project_members!.filter(
      (row) => row.user_id !== other.admin.email,
    );
    after.activity = after.activity!.filter((row) => row.action !== 'project.imported');
    Object.assign(before.projects![0]!, {
      key: 'MOV',
      name: 'Moved',
      lead_id: other.admin.email,
    });
    const mentions = (rows: unknown[]) =>
      JSON.parse(JSON.stringify(rows).replace(/(?<![\w/-])MED-(\d)/g, 'MOV-$1')) as Row[];
    for (const name of ['comments', 'activity', 'issues', 'automation_rules'])
      before[name] = mentions(before[name]!);
    expect(sorted(after)).toEqual(sorted(before));
  });

  it('shows the same issue to people, with pictures that open', async () => {
    const { body } = await other.admin.get(`${other.base}/issues/MOV-2`).expect(200);
    expect(body).toMatchObject({
      title: 'Refunds',
      assignee: { name: 'Developer' },
      reporter: { name: 'Developer' },
      points: 4,
      parent: { key: 'MOV-1' },
      sprint: { name: 'Sprint 1' },
    });
    const comments = await other.admin
      .get(`${other.base}/issues/MOV-2/activity?show=comments`)
      .expect(200);
    const [first, second] = (
      comments.body.entries as { body: string; throughClaude: boolean }[]
    ).sort((a, b) => Number(a.throughClaude) - Number(b.throughClaude));
    expect(second!.throughClaude).toBe(true);
    const id = /kajfile:([\w-]+)/.exec(first!.body)![1]!;
    expect(id).not.toBe(pictureId);
    expect(first!.body).toContain('MOV-1 and https://example.com/MED-1');
    const opened = await binary(other.admin, `${other.base}/attachments/${id}/file`).expect(200);
    expect((opened.body as Buffer).equals(picture)).toBe(true);
  });

  it('brings rules turned off, for the same people and statuses', async () => {
    const { body } = await other.admin.get(`${other.base}/projects/MOV/rules`).expect(200);
    const { rules, choices } = body as {
      rules: { enabled: boolean; trigger: Row; actions: Row[] }[];
      choices: { statuses: { id: string; name: string }[] };
    };
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ enabled: false, actions: [{}, { body: 'As in MOV-1' }] });
    const named = (id: unknown) => choices.statuses.find((one) => one.id === id)?.name;
    expect(named(rules[0]!.trigger.from)).toBe('To do');
    expect(named(rules[0]!.trigger.to)).toBe('In progress');
  });

  it('sends no email and starts nothing', async () => {
    expect(await waitingJobs(other)).toEqual([]);
    expect(await emailsTo(world.developer.email)).toEqual([]);
  });

  it('gives nobody access who was not here', async () => {
    const slug = other.base;
    await world.developer.get(`${slug}/projects/MOV`).expect(404);
    const tokens = await asOwner<{ revoked_at: Date | null; name: string }>(
      `select revoked_at, name from access_tokens where workspace_id = $1`,
      [other.workspaceId],
    );
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((token) => token.revoked_at !== null)).toBe(true);
  });

  it('goes on counting where the project was', async () => {
    const { body } = await other.admin
      .post(`${other.base}/issues`, { project: 'MOV', type: 'task', title: 'Next' })
      .expect(201);
    expect(body.key).toBe('MOV-4');
  });

  it('shows the pull request, and it is live again once GitHub is connected', async () => {
    const pull = async () =>
      (await other.admin.get(`${other.base}/issues/MOV-2`).expect(200)).body.pullRequests[0] as Row;
    expect(await pull()).toMatchObject({ state: 'open', updating: false });
    const { body } = await other.admin.get(`${other.base}/github`).expect(200);
    expect(body.accounts).toEqual([]);
    expect(body.repositories).toEqual([]);
    const github = await sharedGithub();
    const theirs = contents.tables.github_repositories![0]!;
    await connectGithub(github, other, {
      repositories: [
        { id: Number(theirs.github_id), full_name: String(theirs.name), private: true },
      ],
    });
    expect(await pull()).toMatchObject({ updating: true });
  });

  it('can be imported again next to the first, and into the workspace it came from', async () => {
    expect(await importInto(other, file, { key: 'TWO' })).toMatchObject({ state: 'done' });
    expect(await importInto(world, file, { key: 'COPY' })).toMatchObject({ state: 'done' });
    // The pull request is known there already.
    const [{ n }] = (await asOwner<{ n: string }>(
      'select count(*) n from pull_requests where workspace_id = $1',
      [world.workspaceId],
    )) as [{ n: string }];
    expect(n).toBe('1');
  });
});

describe('people who are not here yet', () => {
  let other: World;
  let placeholder: { id: string; name: string; email: string };
  type Member = { id: string; name: string; email: string; active: boolean; placeholder: boolean };
  const members = async () =>
    (await other.admin.get(`${other.base}/members`).expect(200)).body as Member[];
  beforeAll(async () => {
    other = await createWorld();
    expect(await importInto(other, file)).toMatchObject({ state: 'done' });
    placeholder = (await members()).find((one) => one.placeholder && one.name === 'Developer')!;
  });

  it('are placeholders, with the address they had, that only admins see', async () => {
    expect(placeholder).toMatchObject({
      email: world.developer.email,
      active: false,
      placeholder: true,
    });
    const { body } = await other.member.get(`${other.base}/members`).expect(200);
    expect((body as Member[]).some((one) => one.placeholder)).toBe(false);
  });

  it('can never sign in, be reactivated or get a link', async () => {
    const [row] = await asOwner<{ email: string }>('select email from users where id = $1', [
      placeholder.id,
    ]);
    const answer = await other.admin.post('/auth/login', { email: row!.email, password: '!' });
    expect(answer.status).toBe(401);
    const asked = await asOwner<{ found: boolean }>(
      `select password_reset_create($1, 'hash', now() + interval '1 hour', 'link') as found`,
      [row!.email],
    );
    expect(asked[0]!.found).toBe(false);
    const { body } = await other.admin
      .patch(`${other.base}/members/${placeholder.id}`, { active: true })
      .expect(409);
    expect(body.error.code).toBe('placeholder');
  });

  it('are found again by the next import', async () => {
    const { preview } = await send(other, file);
    const same = preview.people.find((one) => one.name === 'Developer')!;
    expect(same.suggested).toMatchObject({ id: placeholder.id, placeholder: true });
  });

  it('become the real person, in everything they did', async () => {
    const person = await createPerson('Dina');
    await addToWorkspace(other.workspaceId, person, 'member');
    await other.admin
      .post(`${other.base}/members/${placeholder.id}/match`, { person: person.id })
      .expect(204);
    const { body } = await person.get(`${other.base}/issues/MOV-2`).expect(200);
    expect(body.assignee).toMatchObject({ id: person.id, name: 'Dina' });
    expect(body.time.minutes).toBe(75);
    expect((await members()).some((one) => one.id === placeholder.id)).toBe(false);
    // Not one column of any table names the placeholder any more.
    const columns = await asOwner<{ t: string; c: string }>(
      `select table_name as t, column_name as c from information_schema.columns
       where table_schema = 'public' and data_type in ('uuid', 'jsonb')`,
    );
    for (const { t, c } of columns) {
      const left = await asOwner(`select 1 from "${t}" where "${c}"::text like $1`, [
        `%${placeholder.id}%`,
      ]);
      expect(left, `${t}.${c}`).toEqual([]);
    }
  });

  it('are matched only once, and only with a person of this workspace', async () => {
    const [one] = (await members()).filter((member) => member.placeholder);
    const match = (id: string, person: string) =>
      other.admin.post(`${other.base}/members/${id}/match`, { person });
    await match(placeholder.id, other.member.id).expect(404);
    await match(other.member.id, other.viewer.id).expect(404);
    await match(one!.id, one!.id).expect(400);
    await match(one!.id, world.member.id).expect(400);
  });

  it('can be chosen while importing, and an account elsewhere is never named', async () => {
    const another = await createWorld();
    const { id, preview } = await send(another, file);
    // They have an account on this server, in another workspace. The answer doesn't say so.
    expect(preview.people.every((one) => one.suggested === null)).toBe(true);
    const developer = preview.people.find((one) => one.name === 'Developer')!;
    const manager = preview.people.find((one) => one.name === 'Manager')!;
    const start = (people: object) =>
      another.admin.post(`${another.base}/project-imports/${id}/import`, {
        name: 'M',
        key: 'MOV',
        people,
      });
    await start({ [developer.id]: world.developer.id }).expect(400);
    await start({
      [developer.id]: another.member.id,
      [manager.id]: another.member.id,
    }).expect(400);
    await start({ [another.member.id]: another.member.id }).expect(400);
    const done = await finish(another, id, {
      name: 'M',
      key: 'MOV',
      people: { [developer.id]: another.member.id },
    });
    expect(done.state).toBe('done');
    const { body } = await another.member.get(`${another.base}/issues/MOV-2`).expect(200);
    expect(body.assignee.id).toBe(another.member.id);
  });
});

describe('files that are not right', () => {
  let other: World;
  beforeAll(async () => {
    other = await createWorld();
  });
  const projectsIn = async () =>
    (
      await asOwner<{ n: string }>(
        `select (select count(*) from projects where workspace_id = $1)
          + (select count(*) from memberships where workspace_id = $1) as n`,
        [other.workspaceId],
      )
    )[0]!.n;

  it.each<[string, () => Promise<Uint8Array> | Uint8Array]>([
    ['no ZIP at all', () => Buffer.from('Hello, this is not a project')],
    ['a ZIP of something else', () => zipSync({ 'a.txt': new Uint8Array([1, 2, 3]) })],
    ['one that was cut off', () => file.subarray(0, 900)],
    [
      'one with a changed byte',
      () => {
        const changed = Buffer.from(file);
        changed[200]! ^= 0xff;
        return changed;
      },
    ],
    [
      'a column that Kaj does not know',
      () => altered(file, (c) => (c.tables.issues![0]!.more = 1)),
    ],
    ['two projects', () => altered(file, (c) => c.tables.projects!.push(c.tables.projects![0]!))],
    [
      'a subtask in an epic',
      () =>
        altered(file, ({ tables }) => {
          const issues = tables.issues!;
          issues.find((one) => one.type === 'subtask')!.parent_id = issues.find(
            (one) => one.type === 'epic',
          )!.id;
        }),
    ],
  ])('refuses %s before anything is saved', async (_what, make) => {
    const before = await projectsIn();
    const { state, problem } = await send(other, await make());
    expect(state).toBe('failed');
    expect(problem).toMatch(/damaged/);
    expect(await projectsIn()).toBe(before);
  });

  it('says when a newer Kaj made it', async () => {
    const { problem } = await send(other, await altered(file, (c) => (c.version = 2)));
    expect(problem).toMatch(/newer Kaj/);
  });

  it.each<[string, (contents: Contents) => void]>([
    [
      'names a status that is not in it',
      (c) => (c.tables.issues![0]!.status_id = world.workspaceId),
    ],
    [
      'names a person who is not in it',
      (c) => (c.tables.issues![0]!.reporter_id = world.member.id),
    ],
    ['breaks a rule of the database', (c) => (c.tables.time_entries![0]!.minutes = 9999)],
    ['has the same number twice', (c) => (c.tables.issues![0]!.number = 2)],
    ['has a character that cannot be stored', (c) => (c.tables.issues![0]!.title = 'a\0b')],
    ['has a page for a picture', (c) => (c.tables.attachments![0]!.name = 'page.html')],
    [
      'lacks a file',
      (c) => c.tables.attachments!.push({ ...c.tables.attachments![0]!, id: world.projectId }),
    ],
  ])('saves nothing at all when it %s', async (_what, change) => {
    const before = await projectsIn();
    const { state, problem } = await importInto(other, await altered(file, change));
    expect(state).toBe('failed');
    expect(problem).toMatch(/damaged/);
    expect(await projectsIn()).toBe(before);
    const left = await asOwner('select 1 from project_import_parts where workspace_id = $1', [
      other.workspaceId,
    ]);
    expect(left).toEqual([]);
  });

  it('asks for another key when it was taken in the meantime, and then goes on', async () => {
    const { id } = await send(other, file);
    const start = (key: string) =>
      other.admin.post(`${other.base}/project-imports/${id}/import`, { name: 'M', key });
    expect((await start('MED').expect(409)).body.error.code).toBe('key_taken');
    await start('LATE').expect(200);
    await other.admin.post(`${other.base}/projects`, { name: 'First', key: 'LATE' }).expect(201);
    await runJobs(other);
    const { body } = await other.admin.get(`${other.base}/project-imports/${id}`).expect(200);
    expect(body).toMatchObject({ state: 'ready', problem: expect.stringContaining('LATE') });
    expect(await finish(other, id, { name: 'M', key: 'LATER' })).toMatchObject({ state: 'done' });
  });
});

describe('without the attached files', () => {
  it('says how many are left out, and imports the rest', async () => {
    const other = await createWorld();
    const small = await exported(world, 'MED', '?without=files');
    expect(Object.keys(unzipSync(small))).toEqual(['project.json']);
    const { id, preview } = await send(other, small);
    expect(preview.files).toMatchObject({ count: 0, leftOut: contents.tables.attachments!.length });
    expect(await finish(other, id, { name: 'M', key: 'MOV' })).toMatchObject({ state: 'done' });
  });

  it('works on a Kaj that has nowhere to keep files', async () => {
    const other = await createWorld();
    useStorage(null);
    const { id, preview } = await send(other, file);
    expect(preview.files).toMatchObject({ count: 0, leftOut: contents.tables.attachments!.length });
    expect(await finish(other, id, { name: 'M', key: 'MOV' })).toMatchObject({ state: 'done' });
    const { body } = await other.admin.get(`${other.base}/issues/MOV-2`).expect(200);
    expect(body.attachments).toEqual([]);
  });
});

describe('an import on its way', () => {
  it('is only for the admin who began it, and gone after a day', async () => {
    const other = await createWorld();
    const { id } = await send(other, file);
    const second = await createPerson('Second Admin');
    await addToWorkspace(other.workspaceId, second, 'admin');
    await second.get(`${other.base}/project-imports/${id}`).expect(404);
    await asOwner(
      `update project_imports set expires_at = now() - interval '1 minute' where id = $1`,
      [id],
    );
    await other.admin.get(`${other.base}/project-imports/${id}`).expect(404);
    expect(await forgetOldImports()).toBeGreaterThan(0);
    expect(await asOwner('select 1 from project_import_parts where import_id = $1', [id])).toEqual(
      [],
    );
  });

  it('does nothing when its job runs twice, or when the admin lost the right', async () => {
    const other = await createWorld();
    const { id } = await send(other, file);
    const done = await finish(other, id, { name: 'M', key: 'MOV' });
    expect(done.state).toBe('done');
    await asOwner(`update jobs set finished_at = null where workspace_id = $1`, [
      other.workspaceId,
    ]);
    await runJobs(other);
    const count = await asOwner(`select 1 from projects where workspace_id = $1 and key = 'MOV'`, [
      other.workspaceId,
    ]);
    expect(count).toHaveLength(1);

    const next = await send(other, file);
    const path = `${other.base}/project-imports/${next.id}`;
    await other.admin.post(`${path}/import`, { name: 'M', key: 'NOPE' }).expect(200);
    await asOwner(`update memberships set role = 'member' where user_id = $1`, [other.admin.id]);
    await runJobs(other);
    expect(
      await asOwner(`select 1 from projects where workspace_id = $1 and key = 'NOPE'`, [
        other.workspaceId,
      ]),
    ).toEqual([]);
  });

  it('removes files it had stored when it fails', async () => {
    const other = await createWorld();
    const { id } = await send(
      other,
      await altered(file, (c) => (c.tables.time_entries![0]!.minutes = 9999)),
    );
    expect(await finish(other, id, { name: 'M', key: 'MOV' })).toMatchObject({ state: 'failed' });
    const key = `${other.workspaceId}/${newIds(id)(pictureId)}`;
    await expect(Promise.resolve(fileStorage()!.read(key))).rejects.toThrow();
  });
});

describe('the ZIP itself', () => {
  it('refuses a part that is too large before reading it', async () => {
    async function* one(): AsyncGenerator<Entry> {
      await Promise.resolve();
      yield { name: 'big', bytes: new Uint8Array(1000) };
    }
    const read = async () => {
      for await (const entry of readZip(writeZip(one()), () => 999)) void entry;
    };
    await expect(read()).rejects.toThrow(/too large/);
  });
});
