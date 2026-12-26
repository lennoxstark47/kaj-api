import { generateKeyPairSync, randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Ctx } from '../src/services/context.js';
import {
  doJobs,
  newCommit,
  startFakeGithub,
  type Asked,
  type FakePull,
  type Repository,
} from '../tests/helpers/fake-github.js';

/* A GitHub for the browser tests, with pages to install the app and sign in. Nothing leaves this computer. */

const appSlug = 'kaj-e2e';
/** Everyone who signs in on this GitHub is the same person, except someone who asked an owner. */
const person = 1001;
const asker = 3003;
/** Owns the accounts where the other may only ask. */
const accountOwner = 2002;

/** Settings of an app that exists only here. Set before anything reads them. */
export const githubSettings = () => ({
  GITHUB_APP_ID: '4242',
  GITHUB_APP_SLUG: appSlug,
  GITHUB_PRIVATE_KEY: Buffer.from(
    generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs1',
      format: 'pem',
    }),
  ).toString('base64'),
  GITHUB_CLIENT_ID: 'Iv1.e2e',
  GITHUB_CLIENT_SECRET: randomUUID(),
  GITHUB_WEBHOOK_SECRET: randomUUID(),
  GITHUB_URL: process.env.GITHUB_URL ?? 'http://127.0.0.1:47180',
  GITHUB_API_URL: process.env.GITHUB_API_URL ?? 'http://127.0.0.1:47181',
});

const page = (title: string, body: string) => ({
  text: `<!doctype html><html lang="en"><title>${title}</title><h1>${title}</h1>${body}</html>`,
  headers: { 'content-type': 'text/html' },
});
const goTo = (address: string) => ({ status: 302, headers: { location: address } });
const safe = (text: string) => text.replace(/[^\w-]/g, '');

export async function startGithubForBrowsers() {
  const { receiveMessage } = await import('../src/services/github/receive.js');
  const home = `${process.env.KAJ_URL}/github/installed`;

  /** Pages for a person, and two addresses where a test changes things. */
  const pages = async ({ method, path, body, headers }: Asked) => {
    const { pathname, searchParams } = new URL(path, 'http://github.test');
    const given = (name: string) => safe(searchParams.get(name) ?? '');
    if (pathname === `/apps/${appSlug}/installations/new`) {
      return page(
        'Install Kaj',
        `<form action="/install"><input type="hidden" name="state" value="${given('state')}">
         <label>Account <input name="login"></label><button>Install</button>
         <button formaction="/ask">Request</button></form>`,
      );
    }
    if (pathname === '/install') {
      const login = given('login');
      const id = await github.install(person, {
        login,
        repositories: ['order-service', 'web-shop'].map((name, index) => ({
          id: Math.floor(Math.random() * 1e12) + index,
          full_name: `${login}/${name}`,
          private: index === 0,
        })),
      });
      return goTo(`${home}?installation_id=${id}&setup_action=install&state=${given('state')}`);
    }
    // An owner gets an email. The test approves it with the address after this one.
    if (pathname === '/ask') {
      const back = goTo(`${home}?setup_action=request&state=${given('state')}`);
      return { ...back, headers: { ...back.headers, 'set-cookie': 'asked=yes; Path=/' } };
    }
    if (method === 'POST' && pathname === '/stand-in/approve') {
      const { login } = JSON.parse(body) as { login: string };
      const repositories = [
        { id: randomInt(1, 2 ** 40), full_name: `${login}/app`, private: true },
      ];
      await github.install(accountOwner, { login, repositories, askedBy: asker });
      return { body: {} };
    }
    if (/^\/organizations\/[\w-]+\/settings\/installations\/\d+$/.test(pathname)) {
      const id = pathname.split('/').at(-1);
      return page(
        'Repository access',
        `<a href="${home}?installation_id=${id}&setup_action=update">Save</a>`,
      );
    }
    if (pathname === '/login/oauth/authorize') {
      const { state, code } = github.signIn(
        `http://github.test${path}`,
        headers.cookie?.includes('asked=yes') ? asker : person,
      );
      const answer = new URLSearchParams({ code, state });
      return goTo(`${searchParams.get('redirect_uri')}?${answer.toString()}`);
    }
    if (method === 'POST' && pathname === '/stand-in/pull') {
      const asked = JSON.parse(body) as { repository: string; checks?: Checks } & Partial<FakePull>;
      const { repository: name, checks, ...fields } = asked;
      const { installation, repository } = find(name);
      const known = pulls.get(`${name}#${fields.number}`);
      const now = new Date();
      const pull = known ?? github.open(repository, { opened: now, updated: now, ...fields });
      if (known) github.change(known, { ...fields, updated: new Date() });
      pulls.set(`${name}#${pull.number}`, pull);
      setChecks(pull, checks);
      await github.announcePull(installation, repository, pull);
      return { body: { url: github.addressOf(repository, pull) } };
    }
    return undefined;
  };

  const pulls = new Map<string, FakePull>();
  type Checks = 'running' | 'passed' | 'failed';
  const setChecks = (pull: FakePull, checks?: Checks) => {
    if (!checks) return;
    const conclusion = { running: null, passed: 'success', failed: 'failure' }[checks];
    const status = checks === 'running' ? 'in_progress' : 'completed';
    github.runs.set(pull.commits.at(-1)!.sha, [{ status, conclusion }]);
  };
  const find = (name: string) => {
    for (const [installation, { repositories }] of github.installations) {
      const repository = repositories.find((one) => one.full_name === name);
      if (repository) return { installation, repository };
    }
    throw new Error(`No repository ${name}`);
  };
  const github = await startFakeGithub({
    tell: (event, message) => receiveMessage(randomUUID(), event, message),
    pages,
  });
  return { github, setChecks };
}

/** The accounts, repositories and pull requests on screens 29 to 33 in Figma. */
export async function sampleGithub(
  { github, setChecks }: Awaited<ReturnType<typeof startGithubForBrowsers>>,
  ownerUrl: string,
) {
  const { chooseRepositories, finishConnecting, getGithub, startConnecting, startSigningIn } =
    await import('../src/services/github/connect.js');
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  const ask = async <T extends object>(text: string, values: unknown[]) =>
    (await owner.query<T>(text, values)).rows;
  const [admin] = await ask<{ workspaceId: string; userId: string }>(
    `select w.id as "workspaceId", u.id as "userId" from workspaces w
     join memberships m on m.workspace_id = w.id join users u on u.id = m.user_id
     where w.slug = $1 and u.email = $2`,
    ['shebok', 'priya@example.com'],
  );
  const ctx: Ctx = {
    ...admin!,
    workspaceSlug: 'shebok',
    workspaceRole: 'admin',
    accessTokenId: null,
    requestId: randomUUID(),
  };
  const jobs = () => doJobs(ask, ctx.workspaceId);

  let nextId = 7_000;
  const connect = async (login: string, names: string[], isPrivate: boolean) => {
    const repositories: Repository[] = names.map((name) => ({
      id: (nextId += 1),
      full_name: `${login}/${name}`,
      private: isPrivate,
    }));
    const installationId = await github.install(person, { login, repositories });
    const stateIn = (url: string) => new URL(url).searchParams.get('state')!;
    const state = stateIn((await startConnecting(ctx, 'sample')).url);
    const { url } = await startSigningIn(ctx, 'sample', { state, installationId });
    await finishConnecting(ctx, 'sample', github.signIn(url, person));
    return { installationId, repositories };
  };
  const health = await connect(
    'shebok-health',
    ['infrastructure', 'order-service', 'pharmacy-portal', 'web-shop'],
    true,
  );
  const labs = await connect('shebok-labs', ['map-tiles'], false);
  github.installations.get(labs.installationId)!.suspended_at = new Date().toISOString();
  await github.announce(labs.installationId, person);

  const { repositories } = await getGithub(ctx);
  const use = (project: string, ...names: string[]) =>
    chooseRepositories(ctx, project, {
      repositories: repositories
        .filter((one) => names.includes(one.name.split('/')[1]!))
        .map((one) => one.id),
    });
  await use('MED', 'order-service', 'web-shop');
  await use('PHR', 'pharmacy-portal', 'web-shop');

  const issues = await ask<{ key: string; title: string }>(
    `select p.key || '-' || i.number as key, i.title from issues i
     join projects p on p.id = i.project_id where i.workspace_id = $1`,
    [ctx.workspaceId],
  );
  const keyOf = (start: string) => issues.find((issue) => issue.title.startsWith(start))!.key;
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const commit = (message: string, by: string, minutes: number) =>
    newCommit(message, by, minutesAgo(minutes).toISOString());
  const day = 24 * 60;
  const open = async (
    name: string,
    issue: string,
    checks: Parameters<typeof setChecks>[1],
    fields: Partial<FakePull>,
  ) => {
    const repository = health.repositories.find((one) => one.full_name.endsWith(`/${name}`))!;
    const over = fields.merged;
    const pull = github.open(repository, {
      branch: `${keyOf(issue).toLowerCase()}-work`,
      commits: [commit(fields.title ?? 'Change', 'priya-sen', 3 * day)],
      ...fields,
      merged: false,
      state: 'open',
    });
    setChecks(pull, checks);
    await github.announcePull(health.installationId, repository, pull);
    await jobs();
    if (!over) return;
    Object.assign(pull, { merged: true, state: 'closed' });
    await github.announcePull(health.installationId, repository, pull);
    await jobs();
  };
  const merged = { merged: true, reviews: [{ login: 'nadia-r', state: 'APPROVED' }] };
  await open('order-service', 'Pharmacist can reject', 'passed', {
    ...merged,
    number: 201,
    title: 'Reject a prescription with a reason',
    updated: minutesAgo(5 * day),
  });
  await open('order-service', 'Reconcile bKash', 'passed', {
    ...merged,
    number: 209,
    title: 'Compare payouts every night',
    author: 'tom-b',
    updated: minutesAgo(4 * day),
  });
  await open('web-shop', 'Limit how often', 'passed', {
    number: 336,
    title: 'Wait an hour after three codes',
    author: 'arif-h',
    updated: minutesAgo(3 * 60),
  });
  await open('web-shop', 'Map pin', 'failed', {
    number: 339,
    title: 'Snap the pin to the nearest road',
    author: 'nadia-r',
    reviews: [{ login: 'arif-h', state: 'CHANGES_REQUESTED' }],
    updated: minutesAgo(2 * 60),
  });
  await open('web-shop', 'Show rider', 'running', {
    number: 340,
    title: 'Draw the rider on the map',
    author: 'tom-b',
    draft: true,
    updated: minutesAgo(60),
  });
  await open('order-service', 'Split one order', 'passed', {
    ...merged,
    number: 218,
    title: 'Pick the second pharmacy by distance and stock',
    author: 'arif-h',
    updated: minutesAgo(day),
    commits: [
      commit('Measure the distance to each pharmacy', 'arif-h', 4 * day),
      commit('Leave out pharmacies without stock', 'arif-h', 3 * day),
      commit('Prefer the nearest of two that are equal', 'priya-sen', 2 * day),
      commit('Test an order that no pair can fill', 'arif-h', 2 * day),
      commit('Explain the choice in the order log', 'arif-h', day),
    ],
  });
  await open('web-shop', 'Split one order', 'running', {
    number: 341,
    title: 'Show two delivery times on the order page',
    reviewers: ['nadia-r'],
    updated: minutesAgo(12),
    commits: [
      commit('Add the second time to the order', 'arif-h', day),
      commit('Split the summary by pharmacy', 'priya-sen', 2 * 60),
      commit('Show a time for each pharmacy', 'priya-sen', 12),
    ],
  });
  await jobs();
  await owner.end();
}
