import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  addToWorkspace,
  app,
  asOwner,
  createPerson,
  createWorld,
  emailsTo,
  linkToken,
  nobody,
  password,
  Person,
} from './helpers/world.js';

const signIn = (email: string, secret = password) =>
  nobody().post('/auth/login', { email, password: secret });
const cookieOf = (response: { headers: Record<string, unknown> }) =>
  (response.headers['set-cookie'] as string[] | undefined)?.[0] ?? '';

describe('signing in', () => {
  it('sets a cookie scripts cannot read, and signs out for good', async () => {
    const person = await createPerson('Priya Sen');
    const response = await signIn(person.email.toUpperCase());
    expect(response.status).toBe(204);
    expect(cookieOf(response)).toMatch(/HttpOnly/);
    expect(cookieOf(response)).toMatch(/SameSite=Lax/);

    const signedIn = new Person(person.id, person.email, cookieOf(response).split(';')[0]!);
    const me = await signedIn.get('/me');
    expect(me.body).toEqual({
      id: person.id,
      email: person.email,
      name: 'Priya Sen',
      theme: 'system',
    });
    await signedIn.post('/auth/logout').expect(204);
    // The old cookie is dead on the server, not only removed from the browser.
    await signedIn.get('/me').expect(401);
  });

  it('gives the same answer for a wrong password and an unknown address', async () => {
    const person = await createPerson();
    const wrong = await signIn(person.email, 'not the password');
    const unknown = await signIn(`${randomUUID()}@example.com`);
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  it('limits tries on one account, even when sent together, and even with the right password', async () => {
    const person = await createPerson();
    const tries = await Promise.all(
      Array.from({ length: 14 }, () => signIn(person.email, 'wrong')),
    );
    expect(tries.filter((r) => r.status === 401)).toHaveLength(10);
    const blocked = await signIn(person.email);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    await signIn((await createPerson()).email).expect(204);
  });

  it('refuses an expired session', async () => {
    const person = await createPerson();
    await asOwner(
      `update sessions set expires_at = now() - interval '1 second' where user_id = $1`,
      [person.id],
    );
    await person.get('/me').expect(401);
  });

  it('never stores the password or the session token', async () => {
    const person = await createPerson();
    const [row] = await asOwner<{ password_hash: string; token_hash: string }>(
      'select password_hash, token_hash from users u join sessions s on s.user_id = u.id where u.id = $1',
      [person.id],
    );
    expect(row!.password_hash).toMatch(/^\$argon2id\$/);
    expect(person.cookie).not.toContain(row!.token_hash);
  });
});

describe('requests from other websites', () => {
  it('are refused without the header, or with another origin', async () => {
    const person = await createPerson();
    const patch = () =>
      request(app).patch('/api/v1/me').set('cookie', person.cookie).send({ name: 'X' });
    await patch().expect(403);
    await patch().set('x-kaj-request', '1').set('origin', 'https://evil.example').expect(403);
    await patch().set('x-kaj-request', '1').set('origin', 'http://localhost:5173').expect(200);
  });
});

describe('your own details', () => {
  it('saves the theme and name, and nothing else', async () => {
    const person = await createPerson();
    await person.patch('/me', { theme: 'dark' }).expect(200);
    const me = await person.patch('/me', { name: 'রহিম', email: 'x@example.com' });
    expect(me.body).toMatchObject({ name: 'রহিম', theme: 'dark', email: person.email });
    await person.patch('/me', { theme: 'pink' }).expect(400);
    await person.patch('/me', {}).expect(400);
  });

  it('lists only your own open workspaces', async () => {
    const [a, b] = await Promise.all([createWorld(), createWorld()]);
    await addToWorkspace(b.workspaceId, a.member, 'admin');
    const both = await a.member.get('/workspaces');
    expect(both.body.map((w: { slug: string; role: string }) => [w.slug, w.role]).sort()).toEqual(
      [
        [a.slug, 'member'],
        [b.slug, 'admin'],
      ].sort(),
    );
    await asOwner('update workspaces set suspended_at = now() where id = $1', [b.workspaceId]);
    expect((await a.member.get('/workspaces')).body).toHaveLength(1);
    await a.member.get(`${b.base}/projects`).expect(404);
  });
});

describe('a forgotten password', () => {
  const ask = (email: string) => nobody().post('/auth/password-reset/request', { email });
  const mailFor = (email: string) =>
    vi.waitFor(async () => {
      const mails = await emailsTo(email);
      expect(mails.length).toBeGreaterThan(0);
      return mails.at(-1)!;
    }, 5000);

  it('is changed by a link that works once and signs out everywhere', async () => {
    const person = await createPerson();
    await ask(person.email).expect(204);
    const token = linkToken((await mailFor(person.email)).text);
    await nobody().post('/auth/password-reset/check', { token }).expect(204);
    await nobody().post('/auth/password-reset', { token, password: 'short' }).expect(400);
    await nobody()
      .post('/auth/password-reset', { token, password: 'a brand new password' })
      .expect(204);

    await person.get('/me').expect(401);
    await signIn(person.email).expect(401);
    await signIn(person.email, 'a brand new password').expect(204);
    await nobody()
      .post('/auth/password-reset', { token, password: 'another password' })
      .expect(410);
  });

  it('refuses an expired link, and a link replaced by a newer one', async () => {
    const person = await createPerson();
    await ask(person.email).expect(204);
    const first = linkToken((await mailFor(person.email)).text);
    await ask(person.email).expect(204);
    await vi.waitFor(async () => expect(await emailsTo(person.email)).toHaveLength(2), 5000);
    await nobody().post('/auth/password-reset/check', { token: first }).expect(410);
    const second = linkToken((await emailsTo(person.email))[1]!.text);
    await asOwner(
      `update password_resets set expires_at = now() - interval '1 second' where user_id = $1`,
      [person.id],
    );
    await nobody()
      .post('/auth/password-reset', { token: second, password: 'a brand new password' })
      .expect(410);
    await signIn(person.email).expect(204);
  });

  it('answers the same for an unknown address, and sends nothing', async () => {
    const unknown = `${randomUUID()}@example.com`;
    await ask(unknown).expect(204);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await emailsTo(unknown)).toEqual([]);
  });

  it('limits how often one address can be emailed', async () => {
    const person = await createPerson();
    for (let i = 0; i < 3; i += 1) await ask(person.email).expect(204);
    await ask(person.email).expect(429);
  });
});

describe('errors', () => {
  it('share one shape', async () => {
    for (const response of [
      await nobody().get('/nothing-here'),
      await nobody().post('/auth/login', { email: 'nope' }),
      await request(app)
        .post('/api/v1/auth/login')
        .set('x-kaj-request', '1')
        .type('json')
        .send('{'),
    ]) {
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(Object.keys(response.body.error)).toEqual(['code', 'message', 'details']);
    }
  });
});
