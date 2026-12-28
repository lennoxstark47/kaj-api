import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import request, { type Test } from 'supertest';
import { afterAll, inject } from 'vitest';
import type { ProjectRole, WorkspaceRole } from '../../src/contract/index.js';
import { createApp } from '../../src/http/app.js';
import { hashPassword } from '../../src/services/secrets.js';
import { startSession } from '../../src/services/auth.js';

export const app = createApp();
export const password = 'correct horse battery';
const passwordHash = await hashPassword(password);

// Kept open for the whole test file, because a new connection for each check is slow.
const owner = new pg.Pool({ connectionString: inject('db').owner, max: 4, allowExitOnIdle: true });
owner.on('error', () => undefined);
afterAll(() => owner.end());

/** Runs SQL as the owner, for arranging and checking. Kaj itself never does this. */
export const asOwner = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await owner.query<T>(text, values)).rows;

export class Person {
  constructor(
    readonly id: string,
    readonly email: string,
    readonly cookie: string,
  ) {}

  private send(test: Test, body?: object) {
    test.set('x-kaj-request', '1').set('cookie', this.cookie);
    return body === undefined ? test : test.send(body);
  }
  get = (path: string) => this.send(request(app).get(`/api/v1${path}`));
  post = (path: string, body: object = {}) => this.send(request(app).post(`/api/v1${path}`), body);
  put = (path: string, body: object = {}) => this.send(request(app).put(`/api/v1${path}`), body);
  patch = (path: string, body: object = {}) =>
    this.send(request(app).patch(`/api/v1${path}`), body);
  delete = (path: string) => this.send(request(app).delete(`/api/v1${path}`));
  /** Sends a file as the web app does: the bytes as they are, and the name in a header. */
  upload = (path: string, name: string, file: string | Uint8Array) =>
    request(app)
      .post(`/api/v1${path}`)
      .set('x-kaj-request', '1')
      .set('cookie', this.cookie)
      .set('content-type', 'application/octet-stream')
      .set('x-kaj-file-name', encodeURIComponent(name))
      .send(Buffer.from(file as string));
  /** One part of an attached file, without a name. */
  sendPart = (path: string, bytes: string | Uint8Array) =>
    request(app)
      .put(`/api/v1${path}`)
      .set('x-kaj-request', '1')
      .set('cookie', this.cookie)
      .set('content-type', 'application/octet-stream')
      .send(Buffer.from(bytes as string));
}

/** Someone not signed in. */
export const nobody = () => new Person('', '', '');

export async function createPerson(name = 'Test Person') {
  const email = `${randomUUID()}@example.com`;
  const rows = await asOwner<{ id: string }>(
    'insert into users (email, name, password_hash) values ($1, $2, $3) returning id',
    [email, name, passwordHash],
  );
  const id = rows[0]!.id;
  return new Person(id, email, `kaj_session=${await startSession(id)}`);
}

export async function addToWorkspace(workspaceId: string, person: Person, role: WorkspaceRole) {
  await asOwner('insert into memberships (workspace_id, user_id, role) values ($1, $2, $3)', [
    workspaceId,
    person.id,
    role,
  ]);
}

/**
 * A workspace with someone in every position: an admin outside the project, a member outside it,
 * and one person in each project role. The project key is always MED.
 */
export async function createWorld() {
  const slug = `test-${randomBytes(8).toString('hex')}`;
  const rows = await asOwner<{ id: string }>(
    'insert into workspaces (slug, name) values ($1, $2) returning id',
    [slug, `Workspace ${slug}`],
  );
  const workspaceId = rows[0]!.id;
  const [admin, member, viewer, developer, manager] = await Promise.all(
    ['Admin', 'Member', 'Viewer', 'Developer', 'Manager'].map((name) => createPerson(name)),
  );
  const people = {
    admin: admin!,
    member: member!,
    viewer: viewer!,
    developer: developer!,
    manager: manager!,
  };
  for (const [name, person] of Object.entries(people)) {
    await addToWorkspace(workspaceId, person, name === 'admin' ? 'admin' : 'member');
  }
  const base = `/w/${slug}`;
  const created = await people.manager.post(`${base}/projects`, { name: 'Medicine', key: 'MED' });
  if (created.status !== 201) throw new Error(`Project not created: ${created.text}`);
  const projectId = created.body.id as string;
  for (const role of ['viewer', 'developer'] satisfies ProjectRole[]) {
    await people.manager
      .put(`${base}/projects/MED/members/${people[role].id}`, { role })
      .expect(200);
  }
  return { slug, workspaceId, base, projectId, ...people };
}

export type World = Awaited<ReturnType<typeof createWorld>>;

export async function newAccessToken(person: Person, world: World, canChange = true) {
  const { body } = await person
    .post(`${world.base}/tokens`, { name: 'Work laptop', canChange })
    .expect(201);
  return body as { id: string; token: string };
}

export async function emailsTo(address: string) {
  const dir = process.env.MAIL_OUTBOX_DIR!;
  const files = await readdir(dir).catch(() => []);
  const mails = await Promise.all(
    files.sort().map(async (file) => JSON.parse(await readFile(join(dir, file), 'utf8')) as Mail),
  );
  return mails.filter((mail) => mail.to === address);
}
type Mail = { to: string; subject: string; text: string };

export const linkToken = (text: string) => /#([\w-]+)/.exec(text)![1]!;
