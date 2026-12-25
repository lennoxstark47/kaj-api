import { createHmac, randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import { doJobs, jobsWaiting, startFakeGithub, type FakeGithub } from './fake-github.js';
import { app, asOwner, type World } from './world.js';

export * from './fake-github.js';

/** Its messages come over HTTP, signed as GitHub signs them. */
export const fakeGithub = () =>
  startFakeGithub({ tell: (event, message) => deliver(event, message).expect(202) });

type Github = {
  accounts: { id: string; name: string; paused: boolean; manageUrl: string }[];
  repositories: { id: string; accountId: string; name: string; projects: string[] }[];
};
export const stateIn = (address: string) => new URL(address).searchParams.get('state')!;

/** The first two steps, up to the address where the admin signs in. */
export async function beginConnecting(world: World, installationId: number, admin = world.admin) {
  const start = await admin.post(`${world.base}/github/connect`).expect(200);
  const state = stateIn((start.body as { url: string }).url);
  const next = await admin
    .post(`${world.base}/github/sign-in`, { state, installationId })
    .expect(200);
  return (next.body as { url: string }).url;
}

/** Connects an account, as an admin who installed it. */
export async function connectGithub(
  github: FakeGithub,
  world: World,
  fields?: Parameters<FakeGithub['install']>[1],
) {
  const person = randomInt(1, 1_000_000_000);
  const installation = await github.install(person, fields);
  const answer = github.signIn(await beginConnecting(world, installation), person);
  const { body } = await world.admin.post(`${world.base}/github/confirm`, answer).expect(200);
  return { installation, github: body as Github };
}

/** Connects an account, and lets MED or other projects use its first repository. */
export async function useRepository(
  github: FakeGithub,
  world: World,
  {
    projects = ['MED'],
    ...fields
  }: Parameters<FakeGithub['install']>[1] & {
    projects?: string[];
  } = {},
) {
  const { installation, github: shown } = await connectGithub(github, world, fields);
  const repository = github.installations.get(installation)!.repositories[0]!;
  const { id } = shown.repositories.find((one) => one.name === repository.full_name)!;
  for (const key of projects) {
    await world.admin
      .put(`${world.base}/projects/${key}/repositories`, { repositories: [id] })
      .expect(204);
  }
  return { installation, repository, repositoryId: id };
}

export const waitingJobs = (world: World) => jobsWaiting(asOwner, world.workspaceId);
export const runJobs = (world: World) => doJobs(asOwner, world.workspaceId);

let shared: Promise<FakeGithub> | undefined;
/** One for the whole test file, for tests that don't look at what it was asked. */
export const sharedGithub = () => (shared ??= fakeGithub());

export const signatureOf = (body: string | Buffer, secret = process.env.GITHUB_WEBHOOK_SECRET!) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

type Sending = { delivery?: string; signature?: string | null; type?: string; body?: string };

/** Sends a message the way GitHub does. */
export function deliver(event: string, message: object, sending: Sending = {}) {
  const body = sending.body ?? JSON.stringify(message);
  const signature = sending.signature === undefined ? signatureOf(body) : sending.signature;
  const post = request(app)
    .post('/api/webhooks/github')
    .set('content-type', sending.type ?? 'application/json')
    .set('user-agent', 'GitHub-Hookshot/test')
    .set('x-github-event', event)
    .set('x-github-delivery', sending.delivery ?? randomUUID());
  if (signature !== null) post.set('x-hub-signature-256', signature);
  return post.send(body);
}
