import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startSession } from '../src/services/auth.js';
import { patience } from '../src/services/github/connect.js';
import { refreshInstallation } from '../src/services/github/installations.js';
import {
  beginConnecting,
  connectGithub,
  fakeGithub,
  stateIn,
  type FakeGithub,
} from './helpers/github.js';
import {
  addToWorkspace,
  asOwner,
  createPerson,
  createWorld,
  Person,
  type World,
} from './helpers/world.js';

let github: FakeGithub;
let world: World;
beforeAll(async () => {
  github = await fakeGithub();
});
afterAll(() => github.stop());
beforeEach(async () => {
  world = await createWorld();
  github.asked.length = 0;
  patience.ms = 0;
});
afterEach(() => {
  github.trouble.answer = null;
});

const confirm = (answer: object, as = world.admin, to = world) =>
  as.post(`${to.base}/github/confirm`, answer);
const accountsOf = async (of: World) => {
  const { body } = await of.admin.get(`${of.base}/github`).expect(200);
  return (body as { accounts: { name: string }[] }).accounts.map((account) => account.name);
};
const historyOf = (of: World) =>
  asOwner(
    `select action, actor_id, old_value, new_value, github_installation_id is not null as on_github
     from activity where workspace_id = $1 and action like '%github%' or action like 'development.%' and workspace_id = $1
     order by created_at`,
    [of.workspaceId],
  );
/** What the job after a message does. */
const refresh = (installation: number, of = world) =>
  refreshInstallation({ id: randomUUID(), workspaceId: of.workspaceId }, installation);

describe('connecting', () => {
  it('goes to GitHub twice, and then shows the account and its repositories', async () => {
    const start = await world.admin.post(`${world.base}/github/connect`).expect(200);
    const first = new URL((start.body as { url: string }).url);
    expect(`${first.origin}${first.pathname}`).toBe(
      `${process.env.GITHUB_URL}/apps/kaj-test/installations/new`,
    );
    const installation = await github.install(501);
    const next = await world.admin
      .post(`${world.base}/github/sign-in`, {
        state: stateIn(first.href),
        installationId: installation,
      })
      .expect(200);
    const second = new URL((next.body as { url: string }).url);
    expect(`${second.origin}${second.pathname}`).toBe(
      `${process.env.GITHUB_URL}/login/oauth/authorize`,
    );
    expect(Object.fromEntries(second.searchParams)).toEqual({
      client_id: 'Iv1.test',
      redirect_uri: `${process.env.KAJ_URL}/github/callback`,
      state: expect.stringMatching(/^[\w-]{43}$/) as string,
      code_challenge: expect.stringMatching(/^[\w-]{43}$/) as string,
      code_challenge_method: 'S256',
    });
    // Each step has its own.
    expect(second.searchParams.get('state')).not.toBe(stateIn(first.href));

    const { body } = await confirm(github.signIn(second.href, 501)).expect(200);
    expect(body).toMatchObject({
      available: true,
      accounts: [
        {
          name: 'shebok-health',
          connectedBy: { id: world.admin.id },
          paused: false,
          manageUrl: `${process.env.GITHUB_URL}/organizations/shebok-health/settings/installations/${installation}`,
        },
      ],
      repositories: [
        { name: 'shebok-health/order-service', private: true, projects: [] },
        { name: 'shebok-health/web-shop', private: true, projects: [] },
      ],
    });
    expect(await historyOf(world)).toEqual([
      {
        action: 'workspace.github_connected',
        actor_id: world.admin.id,
        old_value: null,
        new_value: { account: 'shebok-health' },
        on_github: false,
      },
    ]);
  });

  it("gives the person's token back, and keeps no token or code anywhere", async () => {
    await connectGithub(github, world);
    expect(github.people.size).toBe(0);
    const rows = await asOwner<{ all: string }>(
      `select coalesce(string_agg(t::text, ' '), '') || (select coalesce(string_agg(s::text, ' '), '') from github_sign_ins s where workspace_id = $1) as all
       from github_installations t where workspace_id = $1`,
      [world.workspaceId],
    );
    expect(rows[0]!.all).not.toMatch(/gh[us]_/);
  });

  it('reads every page of repositories', async () => {
    const repositories = Array.from({ length: 230 }, (_, n) => ({
      id: randomInt(1, 2 ** 40),
      full_name: `shebok-health/service-${n}`,
      private: n % 2 === 0,
    }));
    const { github: shown } = await connectGithub(github, world, { repositories });
    expect(shown.repositories).toHaveLength(230);
  });

  it("links to a person's own settings when the account is a person's", async () => {
    const { github: shown, installation } = await connectGithub(github, world, {
      type: 'User',
      login: 'arif-h',
    });
    expect(shown.accounts[0]!.manageUrl).toBe(
      `${process.env.GITHUB_URL}/settings/installations/${installation}`,
    );
  });

  it('can be done for several accounts', async () => {
    await connectGithub(github, world, { login: 'shebok-labs', repositories: [] });
    await connectGithub(github, world, { login: 'Shebok-health', repositories: [] });
    expect(await accountsOf(world)).toEqual(['Shebok-health', 'shebok-labs']);
  });

  it("waits a moment for GitHub's message about the installation", async () => {
    patience.ms = 5000;
    const installation = await github.install(77, { announced: false });
    const answer = github.signIn(await beginConnecting(world, installation), 77);
    const [response] = await Promise.all([
      confirm(answer),
      new Promise((resolve) => setTimeout(resolve, 300)).then(() =>
        github.announce(installation, 77),
      ),
    ]);
    expect(response.status, response.text).toBe(200);
  });
});

describe('connecting is refused', () => {
  const refused = async (answer: object, code: string, as = world.admin, to = world) => {
    const response = await confirm(answer, as, to);
    expect(response.status, response.text).toBe(409);
    expect((response.body as { error: { code: string } }).error.code).toBe(code);
    expect(await accountsOf(to)).toEqual([]);
  };

  it('for a forged installation number', async () => {
    const victims = await github.install(1001);
    // The attacker signs in as themselves, and puts in the number of someone else's installation.
    const answer = github.signIn(await beginConnecting(world, victims), 6666);
    await refused(answer, 'github_not_installer');
    // The same answer for a number that doesn't exist.
    const nothing = github.signIn(await beginConnecting(world, 12345), 6666);
    await refused(nothing, 'github_not_installer');
  });

  it("for someone who can read the repository but didn't install the app", async () => {
    const colleague = 2002;
    const installation = await github.install(2001);
    const answer = github.signIn(await beginConnecting(world, installation), colleague);
    await refused(answer, 'github_not_installer');
    // GitHub was never asked what is in it.
    expect(github.asked.map((one) => one.path)).not.toContain(`/app/installations/${installation}`);
  });

  it('for an installation that another workspace has', async () => {
    const other = await createWorld();
    const installation = await github.install(3001);
    await confirm(
      github.signIn(await beginConnecting(other, installation), 3001),
      other.admin,
      other,
    ).expect(200);
    await refused(github.signIn(await beginConnecting(world, installation), 3001), 'github_taken');
    expect(await accountsOf(other)).toEqual(['shebok-health']);
    // Connecting it again where it already is does no harm.
    const again = github.signIn(await beginConnecting(other, installation), 3001);
    const { body } = await confirm(again, other.admin, other).expect(200);
    expect((body as { accounts: unknown[] }).accounts).toHaveLength(1);
  });

  it('for a state that was used, made up, or skipped a step', async () => {
    const installation = await github.install(4001);
    const answer = github.signIn(await beginConnecting(world, installation), 4001);
    await confirm(answer).expect(200);
    await asOwner('update github_installations set removed_at = now() where installation_id = $1', [
      installation,
    ]);
    await refused(answer, 'github_expired');
    await refused({ ...answer, state: 'made-up' }, 'github_expired');

    const start = await world.admin.post(`${world.base}/github/connect`).expect(200);
    const first = stateIn((start.body as { url: string }).url);
    await refused({ state: first, code: 'any' }, 'github_expired');
    const signIn = () =>
      world.admin.post(`${world.base}/github/sign-in`, { state: first, installationId: 1 });
    expect((await signIn()).status).toBe(200);
    expect((await signIn()).status).toBe(409);
  });

  it('for two at the same moment with one state', async () => {
    const installation = await github.install(4101);
    const answer = github.signIn(await beginConnecting(world, installation), 4101);
    const both = await Promise.all([confirm(answer), confirm(answer)]);
    expect(both.map((one) => one.status).sort()).toEqual([200, 409]);
  });

  it('for a state from another session, another admin or another workspace', async () => {
    const installation = await github.install(5001);
    const answer = github.signIn(await beginConnecting(world, installation), 5001);
    const { id, email } = world.admin;
    const otherBrowser = new Person(id, email, `kaj_session=${await startSession(id)}`);
    await refused(answer, 'github_expired', otherBrowser);
    const colleague = await createPerson('Another Admin');
    await addToWorkspace(world.workspaceId, colleague, 'admin');
    await refused(answer, 'github_expired', colleague);
    const second = await createWorld();
    await addToWorkspace(second.workspaceId, world.admin, 'admin');
    await refused(answer, 'github_expired', world.admin, second);
    // None of that used it up.
    await confirm(answer).expect(200);
  });

  it('for a state that is too old', async () => {
    const installation = await github.install(5101);
    const answer = github.signIn(await beginConnecting(world, installation), 5101);
    await asOwner('update github_sign_ins set expires_at = now() where workspace_id = $1', [
      world.workspaceId,
    ]);
    await refused(answer, 'github_expired');
  });

  it('for a code that is wrong, or that belongs to another sign-in', async () => {
    const installation = await github.install(5201);
    const mine = github.signIn(await beginConnecting(world, installation), 5201);
    await refused({ ...mine, code: 'wrong' }, 'github_expired');
    // Someone else's code, put into this browser. The proof (PKCE) doesn't fit.
    const theirs = github.signIn(await beginConnecting(world, installation), 5201);
    const again = github.signIn(await beginConnecting(world, installation), 5201);
    await refused({ state: again.state, code: theirs.code }, 'github_expired');
  });

  it('when who installed it was told more than a day ago', async () => {
    const installation = await github.install(5301);
    await asOwner(
      `update github_new_installations set created_at = now() - interval '25 hours' where installation_id = $1`,
      [installation],
    );
    const answer = github.signIn(await beginConnecting(world, installation), 5301);
    await refused(answer, 'github_not_installer');
  });

  it('for now, when GitHub is away or asks to wait', async () => {
    for (const answer of [{ status: 502 }, { status: 429, headers: { 'retry-after': '9' } }]) {
      const installation = await github.install(5401);
      const signedIn = github.signIn(await beginConnecting(world, installation), 5401);
      github.trouble.answer = answer;
      const response = await confirm(signedIn);
      github.trouble.answer = null;
      expect(response.status).toBe(503);
      expect(await accountsOf(world)).toEqual([]);
    }
  });
});

describe('finishing later', () => {
  const owner = () => randomInt(1, 1_000_000_000);
  const finish = async (body: object = {}, as = world.admin, to = world) => {
    const response = await as.post(`${to.base}/github/finish`, body).expect(200);
    return (response.body as { url: string }).url;
  };
  const refused = async (answer: object, code: string, as = world.admin, to = world) => {
    const response = await confirm(answer, as, to);
    expect(response.status, response.text).toBe(409);
    const { error } = response.body as { error: { code: string; details: object } };
    expect(error.code).toBe(code);
    expect(await accountsOf(to)).toEqual([]);
    return error.details;
  };
  const age = (installation: number, time: string) =>
    asOwner(
      `update github_new_installations set created_at = now() - $2::interval where installation_id = $1`,
      [installation, time],
    );

  it('connects what an owner approved, for the person who asked', async () => {
    const me = owner();
    const installation = await github.install(owner(), { askedBy: me });
    // They may be away for weeks.
    await age(installation, '29 days');
    const { body } = await confirm(github.signIn(await finish(), me)).expect(200);
    expect(body).toMatchObject({
      accounts: [{ name: 'shebok-health', connectedBy: { id: world.admin.id } }],
    });
    expect((body as { repositories: unknown[] }).repositories).toHaveLength(2);
    expect(await historyOf(world)).toMatchObject([
      { action: 'workspace.github_connected', actor_id: world.admin.id },
    ]);
  });

  it('connects what the person installed themselves, but left halfway', async () => {
    const me = owner();
    await github.install(me);
    await confirm(github.signIn(await finish(), me)).expect(200);
    expect(await accountsOf(world)).toEqual(['shebok-health']);
  });

  it('is refused while no owner has approved, and for anyone else', async () => {
    const [me, stranger] = [owner(), owner()];
    await refused(github.signIn(await finish(), me), 'github_nothing_waiting');
    const installation = await github.install(owner(), { askedBy: me });
    await refused(github.signIn(await finish(), stranger), 'github_nothing_waiting');
    // Naming it doesn't help, and GitHub isn't asked about it.
    github.asked.length = 0;
    const named = await finish({ installationId: installation });
    await refused(github.signIn(named, stranger), 'github_not_installer');
    expect(github.asked.map((one) => one.path)).not.toContain(`/app/installations/${installation}`);
  });

  it('is refused after 30 days, or a day for one that nobody asked for', async () => {
    const [me, installer] = [owner(), owner()];
    const asked = await github.install(installer, { askedBy: me });
    await age(asked, '31 days');
    await refused(github.signIn(await finish(), me), 'github_nothing_waiting');
    // Being asked for doesn't give the owner who approved it more time.
    await age(asked, '2 days');
    await refused(github.signIn(await finish(), installer), 'github_nothing_waiting');
    const named = await finish({ installationId: asked });
    await refused(github.signIn(named, installer), 'github_not_installer');
    const own = await github.install(installer);
    await age(own, '25 hours');
    await refused(github.signIn(await finish(), installer), 'github_nothing_waiting');
  });

  it('asks which one when several wait, and leaves the others for later', async () => {
    const me = owner();
    const first = await github.install(owner(), { login: 'one', askedBy: me, repositories: [] });
    const second = await github.install(owner(), { login: 'two', askedBy: me, repositories: [] });
    const gone = await github.install(owner(), { login: 'three', askedBy: me });
    github.installations.delete(gone);
    const details = await refused(github.signIn(await finish(), me), 'github_several');
    expect(details).toEqual({
      accounts: [
        { installationId: second, name: 'two' },
        { installationId: first, name: 'one' },
      ],
    });
    await confirm(github.signIn(await finish({ installationId: first }), me)).expect(200);
    expect(await accountsOf(world)).toEqual(['one']);
    // Only one waits now, so there is nothing to choose. It may belong to another workspace.
    const other = await createWorld();
    const next = github.signIn(await finish({}, other.admin, other), me);
    await confirm(next, other.admin, other).expect(200);
    expect(await accountsOf(other)).toEqual(['two']);
    expect(await accountsOf(world)).toEqual(['one']);
  });

  it('never finds one that a workspace has or had', async () => {
    const me = owner();
    const installation = await github.install(owner(), { askedBy: me });
    await confirm(github.signIn(await finish(), me)).expect(200);
    const other = await createWorld();
    const again = async () => github.signIn(await finish({}, other.admin, other), me);
    await refused(await again(), 'github_nothing_waiting', other.admin, other);
    await asOwner('update github_installations set removed_at = now() where installation_id = $1', [
      installation,
    ]);
    await refused(await again(), 'github_nothing_waiting', other.admin, other);
  });

  it('needs the same session, person and workspace, and works once', async () => {
    const me = owner();
    await github.install(owner(), { askedBy: me });
    const answer = github.signIn(await finish(), me);
    const { id, email } = world.admin;
    const otherBrowser = new Person(id, email, `kaj_session=${await startSession(id)}`);
    await refused(answer, 'github_expired', otherBrowser);
    const second = await createWorld();
    await addToWorkspace(second.workspaceId, world.admin, 'admin');
    await refused(answer, 'github_expired', world.admin, second);
    // It can't stand in for the step where repositories are chosen.
    await world.admin
      .post(`${world.base}/github/sign-in`, { state: answer.state, installationId: 1 })
      .expect(409);
    await confirm(answer).expect(200);
    expect((await confirm(answer)).status).toBe(409);
  });

  it('can be tried again after GitHub was away', async () => {
    const me = owner();
    await github.install(owner(), { askedBy: me });
    const answer = github.signIn(await finish(), me);
    github.trouble.answer = { status: 502 };
    expect((await confirm(answer)).status).toBe(503);
    github.trouble.answer = null;
    await confirm(github.signIn(await finish(), me)).expect(200);
  });
});

describe('changes on GitHub', () => {
  it('to repositories: added, removed, renamed and made public', async () => {
    const { installation, github: before } = await connectGithub(github, world);
    const [orders, shop] = before.repositories;
    await world.admin
      .put(`${world.base}/projects/MED/repositories`, { repositories: [orders!.id, shop!.id] })
      .expect(204);
    const there = github.installations.get(installation)!;
    const [webShop, orderService] = there.repositories;
    there.login = 'shebok';
    there.repositories = [
      { ...webShop!, full_name: 'shebok/shop', private: false },
      { id: webShop!.id + 5, full_name: 'shebok/new', private: true },
    ];
    await refresh(installation);
    const list = async () =>
      (await world.admin.get(`${world.base}/github`).expect(200)).body as typeof before;
    expect(await list()).toMatchObject({
      accounts: [{ name: 'shebok' }],
      repositories: [
        { name: 'shebok/new', projects: [] },
        { id: shop!.id, name: 'shebok/shop', private: false, projects: ['MED'] },
      ],
    });
    // When it is allowed again, the project uses it again.
    there.repositories.push(orderService!);
    await refresh(installation);
    expect((await list()).repositories.find((one) => one.id === orders!.id)).toMatchObject({
      projects: ['MED'],
    });
  });

  it('to no repositories at all', async () => {
    const { installation } = await connectGithub(github, world);
    github.installations.get(installation)!.repositories = [];
    await refresh(installation);
    const { body } = await world.admin.get(`${world.base}/github`).expect(200);
    expect(body).toMatchObject({ accounts: [{ name: 'shebok-health' }], repositories: [] });
  });

  it('paused, and then continued', async () => {
    const { installation } = await connectGithub(github, world);
    const there = github.installations.get(installation)!;
    there.suspended_at = new Date().toISOString();
    await refresh(installation);
    const { body } = await world.admin.get(`${world.base}/github`).expect(200);
    expect(body).toMatchObject({ accounts: [{ paused: true }] });
    expect((body as { repositories: unknown[] }).repositories).toHaveLength(2);
    there.suspended_at = null;
    await refresh(installation);
    const after = await world.admin.get(`${world.base}/github`).expect(200);
    expect(after.body).toMatchObject({ accounts: [{ paused: false }] });
  });

  it('uninstalled: the account goes, and history says that it happened on GitHub', async () => {
    const { installation } = await connectGithub(github, world);
    github.installations.delete(installation);
    await refresh(installation);
    await refresh(installation); // A job can run twice.
    expect(await accountsOf(world)).toEqual([]);
    expect(await historyOf(world)).toMatchObject([
      { action: 'workspace.github_connected', on_github: false },
      {
        action: 'workspace.github_disconnected',
        actor_id: world.admin.id,
        old_value: { account: 'shebok-health' },
        on_github: true,
      },
    ]);
  });

  it('are not undone by an answer that was asked for earlier', async () => {
    const { installation } = await connectGithub(github, world);
    await asOwner(
      `update github_installations set read_at = now() + interval '1 minute', account_name = 'newer' where installation_id = $1`,
      [installation],
    );
    await refresh(installation);
    expect(await accountsOf(world)).toEqual(['newer']);
  });

  it('are left for later when GitHub is away', async () => {
    const { installation } = await connectGithub(github, world);
    github.trouble.answer = { status: 500 };
    await expect(refresh(installation)).rejects.toThrow('GitHub answered 500');
    expect(await accountsOf(world)).toEqual(['shebok-health']);
  });

  it("never reach another workspace's account", async () => {
    const { installation } = await connectGithub(github, world);
    const other = await createWorld();
    github.installations.delete(installation);
    await refresh(installation, other);
    expect(await accountsOf(world)).toEqual(['shebok-health']);
  });
});

describe('disconnecting', () => {
  const disconnect = async (of = world) => {
    const { body } = await of.admin.get(`${of.base}/github`).expect(200);
    return of.admin.delete(
      `${of.base}/github/${(body as { accounts: { id: string }[] }).accounts[0]!.id}`,
    );
  };

  it('uninstalls the app on GitHub, and says who did it', async () => {
    const { installation } = await connectGithub(github, world);
    expect((await disconnect()).status).toBe(204);
    expect(github.installations.has(installation)).toBe(false);
    const { body } = await world.admin.get(`${world.base}/github`).expect(200);
    expect(body).toMatchObject({ accounts: [], repositories: [] });
    expect((await historyOf(world)).at(-1)).toMatchObject({
      action: 'workspace.github_disconnected',
      actor_id: world.admin.id,
      on_github: false,
    });
  });

  it('works when it was already uninstalled there', async () => {
    const { installation } = await connectGithub(github, world);
    github.installations.delete(installation);
    expect((await disconnect()).status).toBe(204);
    expect(await accountsOf(world)).toEqual([]);
  });

  it('changes nothing when GitHub is away', async () => {
    await connectGithub(github, world);
    github.trouble.answer = { status: 502 };
    expect((await disconnect()).status).toBe(503);
    expect(await accountsOf(world)).toEqual(['shebok-health']);
  });

  it('and connecting again brings back which project used what', async () => {
    const repositories = [{ id: randomInt(1, 2 ** 40), full_name: 'shebok/app', private: true }];
    const { github: before } = await connectGithub(github, world, { repositories });
    const chosen = { repositories: [before.repositories[0]!.id] };
    await world.admin.put(`${world.base}/projects/MED/repositories`, chosen).expect(204);
    await disconnect();
    const { github: after } = await connectGithub(github, world, { repositories });
    expect(after.repositories).toMatchObject([{ name: 'shebok/app', projects: ['MED'] }]);
  });
});

describe('choosing repositories', () => {
  const choose = (repositories: string[], of = world) =>
    of.admin.put(`${of.base}/projects/MED/repositories`, { repositories });

  it('replaces the list, and records what changed', async () => {
    const { github: shown } = await connectGithub(github, world);
    const [orders, shop] = shown.repositories.map((one) => one.id) as [string, string];
    await choose([orders, orders]).expect(204);
    await choose([orders]).expect(204); // Nothing changed, so nothing is recorded.
    await choose([shop]).expect(204);
    await choose([]).expect(204);
    const changes = (await historyOf(world)).filter(
      (row) => row.action === 'development.repositories',
    );
    const names = (value: unknown) => (value as { repositories: string[] }).repositories;
    expect(changes.map((row) => [names(row.old_value), names(row.new_value)])).toEqual([
      [[], ['shebok-health/order-service']],
      [['shebok-health/order-service'], ['shebok-health/web-shop']],
      [['shebok-health/web-shop'], []],
    ]);
  });

  it("refuses a repository of another workspace, one that was removed, and one that isn't there", async () => {
    const other = await createWorld();
    const { github: theirs } = await connectGithub(github, other);
    const { github: ours, installation } = await connectGithub(github, world);
    await choose([theirs.repositories[0]!.id]).expect(400);
    await choose([randomUUID()]).expect(400);
    github.installations.get(installation)!.repositories = [];
    await refresh(installation);
    await choose([ours.repositories[0]!.id]).expect(400);
    expect(await historyOf(world)).toHaveLength(1);
  });

  it('answers 404 for a project that is not there', async () => {
    await world.admin
      .put(`${world.base}/projects/NOPE/repositories`, { repositories: [] })
      .expect(404);
  });

  it('shows in history to developers and managers, and leaves no trace for viewers', async () => {
    const { github: shown } = await connectGithub(github, world);
    await choose([shown.repositories[0]!.id]).expect(204);
    const seenBy = async (person: Person) =>
      (await person.get(`${world.base}/projects/MED/activity`).expect(200)).text;
    for (const person of [world.developer, world.manager, world.admin]) {
      expect(await seenBy(person)).toContain('order-service');
    }
    expect(await seenBy(world.viewer)).not.toMatch(/order-service|development/);
  });
});
