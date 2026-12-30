import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  addToWorkspace,
  asOwner,
  createPerson,
  createWorld,
  emailsTo,
  linkToken,
  nobody,
  password,
  Person,
  type World,
} from './helpers/world.js';
import { runJobs } from './helpers/github.js';

const newEmail = () => `${randomUUID()}@example.com`;
const activityIn = (world: World) =>
  asOwner<{ action: string; actor_id: string; new_value: unknown; old_value: unknown }>(
    'select action, actor_id, old_value, new_value from activity where workspace_id = $1 order by created_at',
    [world.workspaceId],
  );

describe('invitations', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
  });
  const invite = async (email: string, role = 'member') => {
    const response = await world.admin.post(`${world.base}/invitations`, { email, role });
    expect(response.status, response.text).toBe(201);
    return { ...response.body, token: linkToken(response.body.url) } as {
      id: string;
      url: string;
      token: string;
      emailState: string | null;
    };
  };
  const accept = (token: string, body: object) =>
    nobody().post('/invitations/accept', { token, ...body });

  it('let a new person join and sign in', async () => {
    const email = newEmail();
    const { token, url, emailState } = await invite(email);
    expect(emailState).toBe('waiting');
    expect(await emailsTo(email)).toEqual([]);
    await runJobs(world);
    expect((await emailsTo(email))[0]!.text).toContain(url);

    const preview = await nobody().post('/invitations/preview', { token });
    expect(preview.body).toEqual({
      workspaceName: `Workspace ${world.slug}`,
      email,
      hasAccount: false,
    });
    await accept(token, { password }).expect(400); // no name
    await accept(token, { name: 'Tom', password: 'short' }).expect(400);
    const joined = await accept(token, { name: 'Tom Becker', password });
    expect(joined.body).toEqual({ workspace: world.slug });

    const signedIn = await nobody().post('/auth/login', { email, password });
    const cookie = (signedIn.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const tom = new Person('', email, cookie);
    expect((await tom.get(`${world.base}/`)).body).toMatchObject({ role: 'member' });
    await accept(token, { name: 'Again', password }).expect(410);
    const last = (await activityIn(world)).at(-1)!;
    expect(last.action).toBe('person.joined');
  });

  it('ask someone with an account for their own password', async () => {
    const person = await createPerson('Existing');
    const { token } = await invite(person.email, 'admin');
    expect((await nobody().post('/invitations/preview', { token })).body.hasAccount).toBe(true);
    await accept(token, { name: 'Thief', password: 'a different password' }).expect(401);
    await person.get(`${world.base}/`).expect(404);
    await accept(token, { name: 'Ignored', password }).expect(200);
    expect((await person.get(`${world.base}/`)).body.role).toBe('admin');
    expect((await person.get('/me')).body.name).toBe('Existing');
  });

  it('stop working when they expire, are withdrawn or are replaced', async () => {
    const answer = { name: 'Late', password };
    const expired = await invite(newEmail());
    await asOwner(`update invitations set expires_at = now() - interval '1 second' where id = $1`, [
      expired.id,
    ]);
    await accept(expired.token, answer).expect(410);

    const withdrawn = await invite(newEmail());
    await world.admin.delete(`${world.base}/invitations/${withdrawn.id}`).expect(204);
    await accept(withdrawn.token, answer).expect(410);

    const email = newEmail();
    const replaced = await invite(email);
    const current = await invite(email);
    await accept(replaced.token, answer).expect(410);
    await accept(current.token, answer).expect(200);
    await accept('made-up', answer).expect(410);
  });

  it('can be used by only one of two people at the same moment', async () => {
    const { token } = await invite(newEmail());
    const results = await Promise.all(
      [1, 2, 3].map(() => accept(token, { name: 'Race', password })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it("don't work for a suspended workspace", async () => {
    const other = await createWorld();
    const response = await other.admin.post(`${other.base}/invitations`, {
      email: newEmail(),
      role: 'member',
    });
    await asOwner('update workspaces set suspended_at = now() where id = $1', [other.workspaceId]);
    await accept(linkToken(response.body.url), { name: 'A', password }).expect(410);
  });

  it('are refused for someone already here', async () => {
    const response = await world.admin.post(`${world.base}/invitations`, {
      email: world.member.email,
      role: 'member',
    });
    expect(response.body.error.code).toBe('already_member');
  });

  it('never show the link or its hash again', async () => {
    const { token } = await invite(newEmail());
    const list = await world.admin.get(`${world.base}/invitations`);
    expect(list.text).not.toContain(token);
    expect(list.text).not.toMatch(/hash/i);
  });
});

describe('people in a workspace', () => {
  it('only show addresses to people who manage them, apart from your own', async () => {
    const world = await createWorld();
    const { text } = await world.member.get(`${world.base}/members`);
    expect(text.match(/@/g)).toHaveLength(1);
    expect(text).toContain(world.member.email);
    expect((await world.admin.get(`${world.base}/members`)).text).toContain(world.member.email);
  });

  it('lose access on the next request when deactivated, but only here', async () => {
    const [world, other] = await Promise.all([createWorld(), createWorld()]);
    await addToWorkspace(other.workspaceId, world.developer, 'member');
    const path = `${world.base}/members/${world.developer.id}`;
    await world.developer.get(`${world.base}/projects/MED`).expect(200);
    await world.admin.patch(path, { active: false }).expect(200);
    await world.developer.get(`${world.base}/projects/MED`).expect(404);
    await world.developer.get(`${other.base}/projects`).expect(200);
    expect((await world.manager.get(`${world.base}/projects/MED/members`)).text).not.toContain(
      world.developer.id,
    );
    // Someone deactivated can't be put back through a project.
    await world.manager
      .put(`${world.base}/projects/MED/members/${world.developer.id}`, { role: 'manager' })
      .expect(404);

    await world.admin.patch(path, { active: true }).expect(200);
    await world.developer.get(`${world.base}/projects/MED`).expect(200);
    expect((await activityIn(world)).map((row) => row.action)).toEqual(
      expect.arrayContaining(['person.deactivated', 'person.reactivated']),
    );
  });

  it('feel a role change on the next request', async () => {
    const world = await createWorld();
    await world.member.get(`${world.base}/invitations`).expect(403);
    await world.admin
      .patch(`${world.base}/members/${world.member.id}`, { role: 'admin' })
      .expect(200);
    await world.member.get(`${world.base}/invitations`).expect(200);
  });

  it('always include an admin', async () => {
    const world = await createWorld();
    const self = `${world.base}/members/${world.admin.id}`;
    for (const change of [{ role: 'member' }, { active: false }]) {
      const response = await world.admin.patch(self, change);
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('last_admin');
    }
  });

  it('always include an admin, even when two leave at the same moment', async () => {
    const world = await createWorld();
    await world.admin
      .patch(`${world.base}/members/${world.member.id}`, { role: 'admin' })
      .expect(200);
    const results = await Promise.all([
      world.admin.patch(`${world.base}/members/${world.member.id}`, { role: 'member' }),
      world.member.patch(`${world.base}/members/${world.admin.id}`, { role: 'member' }),
    ]);
    // The second may already have lost the right to do it (403), or be the last admin (409).
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const [left] = await asOwner<{ n: string }>(
      `select count(*) n from memberships where workspace_id = $1 and role = 'admin' and deactivated_at is null`,
      [world.workspaceId],
    );
    expect(Number(left!.n)).toBe(1);
  });

  it("can't be deactivated while they are a project's only manager", async () => {
    const world = await createWorld();
    const path = `${world.base}/members/${world.manager.id}`;
    const refused = await world.admin.patch(path, { active: false });
    expect(refused.body.error).toMatchObject({ code: 'last_manager', details: { project: 'MED' } });
    await world.admin
      .put(`${world.base}/projects/MED/members/${world.developer.id}`, { role: 'manager' })
      .expect(200);
    await world.admin.patch(path, { active: false }).expect(200);
    expect((await world.admin.get(`${world.base}/projects/MED`)).body.lead.id).toBe(
      world.developer.id,
    );
  });
});
