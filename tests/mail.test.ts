import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { safeError } from '../src/http/log.js';
import { invitationMail } from '../src/services/mail-jobs.js';
import {
  checkMail,
  forgetAway,
  inOrder,
  MailNotSent,
  onMailFailure,
  sendBySmtp,
  sendMail,
  serviceAt,
} from '../src/services/mail.js';
import { fakeSmtp, type FakeSmtp } from './helpers/fake-smtp.js';
import { runJobs } from './helpers/github.js';
import { asOwner, createWorld, emailsTo, linkToken, nobody, type World } from './helpers/world.js';

const mail = { to: 'ana@example.com', subject: 'Hi', text: 'Hello Ana' };
let first: FakeSmtp;
let second: FakeSmtp;
const told: string[] = [];

beforeAll(async () => {
  [first, second] = await Promise.all([fakeSmtp('localhost'), fakeSmtp('127.0.0.1')]);
  onMailFailure((failure) => told.push(failure.message));
});
afterAll(() => Promise.all([first.close(), second.close()]));

/** Uses the two servers in place of the folder that tests write emails to. */
const useServers = (on: boolean) =>
  Object.assign(config(), {
    SMTP_URL: on ? first.url : undefined,
    SMTP_BACKUP_URL: on ? second.url : undefined,
    MAIL_OUTBOX_DIR: on ? undefined : process.env.MAIL_OUTBOX_DIR,
    MAIL_FROM: 'Kaj <kaj@example.com>',
  });

beforeEach(() => {
  forgetAway();
  told.length = 0;
  for (const server of [first, second]) {
    Object.assign(server, { behaviour: 'works', asked: 0, received: [] });
  }
  useServers(true);
  return () => void useServers(false);
});

describe('a mail server that never answers', () => {
  // It must not hold up the queue, or the other service (KDEV-89).
  it('fails within the deadline', async () => {
    first.behaviour = 'silent';
    const started = Date.now();
    await expect(sendBySmtp(first.url, mail, 1_000)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe('two mail services', () => {
  const both = () => [first.service, second.service];

  it('are known by the address of their server', () => {
    const name = (url: string) => serviceAt(url).name;
    expect(name('smtp://a:b@email-smtp.ap-south-1.amazonaws.com:587')).toBe('Amazon SES');
    expect(name('smtp://a%40smtp-brevo.com:b@smtp-relay.brevo.com:587?requireTLS=true')).toBe(
      'Brevo',
    );
    expect(name('smtp://a:b@mail.example.com')).toBe('mail.example.com');
    expect(name('smtp://a:b@amazonaws.com.example.com')).toBe('amazonaws.com.example.com');
  });

  it('are tried in the chosen order, and an unknown choice changes nothing', () => {
    const order = (choice: string | null) => inOrder(choice).map(({ id }) => id);
    expect(order(null)).toEqual(['localhost', '127.0.0.1']);
    expect(order('127.0.0.1')).toEqual(['127.0.0.1', 'localhost']);
    expect(order('gone')).toEqual(['localhost', '127.0.0.1']);
  });

  it('uses only the first while it works', async () => {
    expect((await sendMail(mail, both())).id).toBe('localhost');
    expect(first.received[0]).toContain('Hello Ana');
    expect(second.asked).toBe(0);
    expect(told).toEqual([]);
  });

  it('uses the other when the login is refused, and says which one failed', async () => {
    first.behaviour = 'refuses login';
    expect((await sendMail(mail, both())).id).toBe('127.0.0.1');
    expect(second.received).toHaveLength(1);
    expect(told).toEqual(['Mail service failed. localhost: EAUTH AUTH PLAIN 535']);
  });

  it('uses the other when the first can’t be reached, and begins there for a while', async () => {
    const closed = serviceAt('smtp://kaj:SECRET@localhost:1');
    await sendMail(mail, [closed, second.service]);
    expect(told).toHaveLength(1);
    await sendMail(mail, [closed, second.service]);
    // The second email didn't wait for the one that is away.
    expect(told).toHaveLength(1);
    expect(second.received).toHaveLength(2);
  });

  it('fails when both do, without the address, the link or a password in the message', async () => {
    first.behaviour = 'refuses login';
    second.behaviour = 'refuses address';
    const error = await sendMail(mail, both()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailNotSent);
    expect((error as MailNotSent).hopeless).toBe(false);
    const line = JSON.stringify(safeError(error));
    expect(line).toContain('localhost: EAUTH');
    expect(line).toContain('127.0.0.1: EENVELOPE');
    expect(line).not.toMatch(/ana@|SECRET|Hello/);
  });

  it('knows an address that every service refuses', async () => {
    first.behaviour = second.behaviour = 'refuses address';
    await expect(sendMail(mail, both())).rejects.toMatchObject({ hopeless: true });
  });

  it('are checked without sending anything', async () => {
    second.behaviour = 'refuses login';
    expect(await checkMail()).toEqual([
      { name: 'localhost', problem: null },
      { name: '127.0.0.1', problem: expect.stringContaining('EAUTH') },
    ]);
    expect(first.received).toEqual([]);
  });
});

describe('an emailed invitation', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
  });
  const invite = async (email = `${randomUUID()}@example.com`) => {
    const { body } = await world.admin
      .post(`${world.base}/invitations`, { email, role: 'member' })
      .expect(201);
    return body as { id: string; url: string; email: string };
  };
  const stateOf = async (id: string) => {
    const { body } = await world.admin.get(`${world.base}/invitations`).expect(200);
    const { emailState, emailedBy } = (
      body as { id: string; emailState: string; emailedBy: string | null }[]
    ).find((one) => one.id === id)!;
    return { emailState, emailedBy };
  };
  const run = (invitation: string, attempt = 1) =>
    invitationMail.run(
      { id: randomUUID(), workspaceId: world.workspaceId, attempt },
      { invitation },
    );
  const locked = async (id: string) =>
    (
      await asOwner<{ link_locked: string | null }>(
        'select link_locked from invitations where id = $1',
        [id],
      )
    )[0]!.link_locked;

  it('waits while no service answers, and is sent once one does', async () => {
    first.behaviour = second.behaviour = 'refuses login';
    const { id, url } = await invite();
    expect(await stateOf(id)).toEqual({ emailState: 'waiting', emailedBy: null });
    await expect(run(id)).rejects.toThrow(MailNotSent);
    expect(await stateOf(id)).toEqual({ emailState: 'waiting', emailedBy: null });
    second.behaviour = 'works';
    await run(id, 2);
    expect(await stateOf(id)).toEqual({ emailState: 'sent', emailedBy: '127.0.0.1' });
    expect(second.received).toHaveLength(1);
    // Long lines are folded in an email.
    expect(second.received[0]!.replace(/=\n/g, '')).toContain(linkToken(url));
  });

  it('is sent once, even if its job runs again', async () => {
    const { id } = await invite();
    await run(id);
    await run(id);
    expect(first.received).toHaveLength(1);
  });

  it('is given up after the last try, or when the address is refused', async () => {
    first.behaviour = second.behaviour = 'refuses login';
    const late = await invite();
    await run(late.id, 8);
    expect(await stateOf(late.id)).toEqual({ emailState: 'failed', emailedBy: null });
    expect(told.at(-1)).toMatch(/localhost.*127\.0\.0\.1/);
    first.behaviour = second.behaviour = 'refuses address';
    const wrong = await invite();
    await run(wrong.id, 1);
    expect(await stateOf(wrong.id)).toEqual({ emailState: 'failed', emailedBy: null });
    // The link itself still works, because the admin has it too.
    await nobody()
      .post('/invitations/preview', { token: linkToken(wrong.url) })
      .expect(200);
  });

  it('is not sent after it was withdrawn, accepted or expired', async () => {
    const withdrawn = await invite();
    await world.admin.delete(`${world.base}/invitations/${withdrawn.id}`).expect(204);
    const accepted = await invite();
    await nobody()
      .post('/invitations/accept', {
        token: linkToken(accepted.url),
        name: 'Tom',
        password: 'correct horse battery',
      })
      .expect(200);
    const expired = await invite();
    await asOwner(`update invitations set expires_at = now() where id = $1`, [expired.id]);
    for (const { id } of [withdrawn, accepted, expired]) await run(id);
    expect(first.asked + second.asked).toBe(0);
    expect(await locked(accepted.id)).toBeNull();
    expect(await locked(expired.id)).toBeNull();
  });

  it('holds the newest link only, after inviting the same person again', async () => {
    const old = await invite();
    const { id, url } = await invite(old.email);
    expect(id).toBe(old.id);
    await runJobs(world); // The jobs of both links.
    const mails = first.received.filter((text) => text.includes(old.email));
    expect(mails).toHaveLength(1);
    expect(mails[0]!.replace(/=\n/g, '')).toContain(linkToken(url));
  });

  it('keeps the token encrypted, tied to its row, and out of the job', async () => {
    const { id, url, email } = await invite();
    const token = linkToken(url);
    expect(await locked(id)).toMatch(/^v1\./);
    const [stored] = await asOwner<{ all: string }>(
      `select (select json_agg(i) from invitations i where workspace_id = $1)::text
         || (select json_agg(j) from jobs j where workspace_id = $1)::text as all`,
      [world.workspaceId],
    );
    expect(stored!.all).not.toContain(token);
    const other = await invite();
    await asOwner(
      `update invitations set link_locked = (select link_locked from invitations where id = $1) where id = $2`,
      [id, other.id],
    );
    await run(other.id);
    expect(first.received).toEqual([]);
    expect(await stateOf(other.id)).toMatchObject({ emailState: 'failed' });
    const jobs = await asOwner<{ payload: object }>(
      `select payload from jobs where workspace_id = $1`,
      [world.workspaceId],
    );
    expect(JSON.stringify(jobs)).not.toContain(email);
  });

  it('says so when this server can’t send email', async () => {
    Object.assign(config(), { SMTP_URL: undefined, SMTP_BACKUP_URL: undefined });
    const { id } = await invite();
    expect(await stateOf(id)).toEqual({ emailState: null, emailedBy: null });
    expect(await locked(id)).toBeNull();
    expect((await world.admin.get(`${world.base}/mail/settings`)).body).toEqual({ services: [] });
  });
});

describe('the choice of an admin', () => {
  let world: World;
  let other: World;
  beforeAll(async () => {
    [world, other] = await Promise.all([createWorld(), createWorld()]);
  });
  const names = async (of: World) =>
    (
      (await of.admin.get(`${of.base}/mail/settings`).expect(200)).body as {
        services: { name: string }[];
      }
    ).services.map(({ name }) => name);

  it('puts a service first for this workspace alone, and is recorded', async () => {
    expect(await names(world)).toEqual(['localhost', '127.0.0.1']);
    const { body, text } = await world.admin
      .patch(`${world.base}/mail/settings`, { first: '127.0.0.1' })
      .expect(200);
    expect(body.services[0]).toEqual({ id: '127.0.0.1', name: '127.0.0.1' });
    expect(text).not.toContain('SECRET');
    expect(await names(world)).toEqual(['127.0.0.1', 'localhost']);
    expect(await names(other)).toEqual(['localhost', '127.0.0.1']);

    const email = `${randomUUID()}@example.com`;
    await world.admin.post(`${world.base}/invitations`, { email, role: 'member' }).expect(201);
    await runJobs(world);
    expect(second.received).toHaveLength(1);
    expect(first.asked).toBe(0);

    // The same choice again is no change.
    await world.admin.patch(`${world.base}/mail/settings`, { first: '127.0.0.1' }).expect(200);
    const history = await asOwner(
      `select field, old_value, new_value from activity where workspace_id = $1 and field = 'mail_service'`,
      [world.workspaceId],
    );
    expect(history).toEqual([
      { field: 'mail_service', old_value: 'localhost', new_value: '127.0.0.1' },
    ]);
  });

  it('must be a service this server has', async () => {
    const { body } = await world.admin
      .patch(`${world.base}/mail/settings`, { first: 'brevo' })
      .expect(400);
    expect(JSON.stringify(body)).toContain('Choose one of the services');
  });

  it('is for admins of the workspace only', async () => {
    const path = `${world.base}/mail/settings`;
    await world.manager.get(path).expect(403);
    await world.manager.patch(path, { first: 'localhost' }).expect(403);
    await other.admin.get(path).expect(404);
    await other.admin.patch(path, { first: 'localhost' }).expect(404);
  });
});

it('writes emails to the folder when one is set, whatever the services', async () => {
  Object.assign(config(), { MAIL_OUTBOX_DIR: process.env.MAIL_OUTBOX_DIR });
  const to = `${randomUUID()}@example.com`;
  await sendMail({ ...mail, to }, [first.service]);
  expect(first.asked).toBe(0);
  await vi.waitFor(async () => expect(await emailsTo(to)).toMatchObject([{ by: 'localhost' }]));
});
