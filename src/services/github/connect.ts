import { createHash, createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { and, asc, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { config } from '../../config.js';
import type {
  chooseRepositoriesBody,
  confirmGithubBody,
  signInToGithubBody,
} from '../../contract/index.js';
import { database, withWorkspace, type Tx } from '../../db/client.js';
import {
  githubInstallations,
  githubRepositories,
  githubSignIns,
  projectRepositories,
  projects,
  users,
} from '../../db/schema.js';
import { record } from '../activity.js';
import type { Ctx } from '../context.js';
import { conflict, invalid, notFound } from '../errors.js';
import { addJobOnce } from '../jobs.js';
import { requirePermission } from '../permissions.js';
import { findProject } from '../projects.js';
import { hashToken, newToken } from '../secrets.js';
import { whileWaiting, whoSignedIn } from './api.js';
import { markRemoved, readInstallation, saveInstallation, uninstall } from './installations.js';
import { repositoryJob } from './kinds.js';
import { githubSettings } from './settings.js';

/*
 * Connecting a GitHub account takes three steps: the admin chooses repositories on GitHub, signs in
 * there, and Kaj checks that they are the one who installed the app. The number of the installation
 * comes back in an address that anyone can write, so it proves nothing. GitHub's signed message
 * about the installation does.
 */

/** Long enough to find the right person in a company. */
const lifetimeMs = 60 * 60 * 1000;
/** The message about a new installation can come a moment after the person does. */
export const patience = { ms: 10_000, everyMs: 500 };

function mayConnect(ctx: Ctx) {
  requirePermission(ctx, 'workspace.integrations');
  const settings = githubSettings();
  if (!settings) throw conflict('github_off', "GitHub isn't set up on this Kaj server.");
  return settings;
}

// Apart from the hash that finds the session, so this one is of no use for that.
const hashSession = (token: string) => hashToken(`github:${token}`);
const returnTo = () => `${config().KAJ_URL.replace(/\/+$/, '')}/github/callback`;
/** Proves at the end that it is Kaj who began (PKCE). Made from the state, so it isn't stored. */
const verifierFor = (state: string) =>
  createHmac('sha256', config().KAJ_SECRET).update(`pkce:${state}`).digest('base64url');

async function newState(tx: Tx, ctx: Ctx, session: string, installationId: number | null) {
  const state = newToken();
  await tx.delete(githubSignIns).where(lt(githubSignIns.expiresAt, new Date()));
  await tx.insert(githubSignIns).values({
    workspaceId: ctx.workspaceId,
    userId: ctx.userId,
    stateHash: hashToken(state),
    sessionHash: hashSession(session),
    installationId,
    expiresAt: new Date(Date.now() + lifetimeMs),
  });
  return state;
}

/** Works once, in the browser that began, in the same workspace. */
async function useState(
  tx: Tx,
  ctx: Ctx,
  session: string,
  state: string,
  step: 'choosing' | 'signing in',
) {
  const [used] = await tx
    .delete(githubSignIns)
    .where(
      and(
        eq(githubSignIns.stateHash, hashToken(state)),
        eq(githubSignIns.sessionHash, hashSession(session)),
        eq(githubSignIns.userId, ctx.userId),
        sql`${githubSignIns.expiresAt} > now()`,
        (step === 'choosing' ? isNull : isNotNull)(githubSignIns.installationId),
      ),
    )
    .returning({ installationId: githubSignIns.installationId });
  if (!used) throw startAgain();
  return used;
}
const startAgain = () =>
  conflict('github_expired', 'This has expired or was already used. Connect GitHub again.');

/** Where to choose an account and its repositories. */
export async function startConnecting(ctx: Ctx, session: string) {
  const { url, slug } = mayConnect(ctx);
  const state = await withWorkspace(ctx, (tx) => newState(tx, ctx, session, null));
  return { url: `${url}/apps/${slug}/installations/new?state=${state}` };
}

/** Where to sign in, after GitHub came back with an installation. */
export async function startSigningIn(
  ctx: Ctx,
  session: string,
  { state, installationId }: z.infer<typeof signInToGithubBody>,
) {
  const { url, clientId } = mayConnect(ctx);
  const next = await withWorkspace(ctx, async (tx) => {
    await useState(tx, ctx, session, state, 'choosing');
    return newState(tx, ctx, session, installationId);
  });
  const question = new URLSearchParams({
    client_id: clientId,
    redirect_uri: returnTo(),
    state: next,
    code_challenge: createHash('sha256').update(verifierFor(next)).digest('base64url'),
    code_challenge_method: 'S256',
  });
  return { url: `${url}/login/oauth/authorize?${question.toString()}` };
}

/** Whether GitHub's signed message named this person as the one who installed the app. */
async function installedBy(installation: number, person: number) {
  const until = Date.now() + patience.ms;
  for (;;) {
    const { rows } = await database().execute<{ fits: boolean | null }>(
      sql`select github_installed_by(${installation}, ${person}) as fits`,
    );
    const fits = rows[0]!.fits;
    if (fits !== null) return fits;
    if (Date.now() >= until) return false;
    await sleep(patience.everyMs);
  }
}

/** The last step. After it, the admin can choose repositories for projects. */
export async function finishConnecting(
  ctx: Ctx,
  session: string,
  { state, code }: z.infer<typeof confirmGithubBody>,
) {
  mayConnect(ctx);
  // Used up before anything else, so a second try with the same state finds nothing.
  const used = await withWorkspace(ctx, (tx) => useState(tx, ctx, session, state, 'signing in'));
  const installationId = used.installationId!;
  const person = await whileWaiting(() => whoSignedIn(code, verifierFor(state), returnTo()));
  if (person === null) throw startAgain();
  const found =
    (await installedBy(installationId, person)) &&
    (await whileWaiting(() => readInstallation(installationId)));
  if (!found) {
    // The same for a wrong number, so nobody learns which installations exist.
    throw conflict(
      'github_not_installer',
      "GitHub doesn't confirm that you installed Kaj there. Only the person who installs it can connect it. If that was you, uninstall Kaj on GitHub, then connect again.",
    );
  }
  await withWorkspace(ctx, async (tx) => {
    const { accountName, accountType, readAt } = found;
    const [added] = await tx
      .insert(githubInstallations)
      .values({
        workspaceId: ctx.workspaceId,
        installationId,
        accountName,
        accountType,
        connectedBy: ctx.userId,
        readAt,
      })
      .onConflictDoNothing()
      .returning({ id: githubInstallations.id, workspaceId: githubInstallations.workspaceId });
    if (added) {
      await saveInstallation(tx, added, found);
      await record(tx, ctx, {
        action: 'workspace.github_connected',
        newValue: { account: accountName },
      });
      return;
    }
    const [ours] = await tx
      .select({ id: githubInstallations.id })
      .from(githubInstallations)
      .where(
        and(
          eq(githubInstallations.installationId, installationId),
          isNull(githubInstallations.removedAt),
        ),
      );
    if (!ours) {
      throw conflict(
        'github_taken',
        'This GitHub account is already connected to another workspace. Disconnect it there first.',
      );
    }
  });
  return getGithub(ctx);
}

/** Where the account's owner changes what Kaj may read, or removes it. */
function manageUrl({ url, slug }: { url: string; slug: string }, row: InstallationRow) {
  const page = `settings/installations/${row.installationId}`;
  if (row.accountType === 'User') return `${url}/${page}`;
  if (row.accountType === 'Organization') {
    return `${url}/organizations/${encodeURIComponent(row.accountName)}/${page}`;
  }
  return `${url}/apps/${slug}`;
}
type InstallationRow = Pick<
  typeof githubInstallations.$inferSelect,
  'installationId' | 'accountName' | 'accountType'
>;

export async function getGithub(ctx: Ctx) {
  requirePermission(ctx, 'workspace.integrations');
  const settings = githubSettings();
  return withWorkspace(ctx, async (tx) => {
    const accounts = await tx
      .select({
        id: githubInstallations.id,
        installationId: githubInstallations.installationId,
        accountName: githubInstallations.accountName,
        accountType: githubInstallations.accountType,
        connectedAt: githubInstallations.createdAt,
        readAt: githubInstallations.readAt,
        suspendedAt: githubInstallations.suspendedAt,
        connectedBy: { id: users.id, name: users.name },
      })
      .from(githubInstallations)
      .innerJoin(users, eq(users.id, githubInstallations.connectedBy))
      .where(isNull(githubInstallations.removedAt))
      .orderBy(asc(sql`lower(${githubInstallations.accountName})`));
    const repositories = await tx
      .select({
        id: githubRepositories.id,
        accountId: githubRepositories.githubInstallationId,
        name: githubRepositories.name,
        private: githubRepositories.private,
      })
      .from(githubRepositories)
      .where(isNull(githubRepositories.removedAt))
      .orderBy(asc(sql`lower(${githubRepositories.name})`));
    const uses = await tx
      .select({ repositoryId: projectRepositories.repositoryId, key: projects.key })
      .from(projectRepositories)
      .innerJoin(projects, eq(projects.id, projectRepositories.projectId))
      .orderBy(asc(projects.key));
    const usedBy = new Map<string, string[]>();
    for (const { repositoryId, key } of uses) {
      usedBy.set(repositoryId, [...(usedBy.get(repositoryId) ?? []), key]);
    }
    return {
      available: settings !== null,
      accounts: accounts.map((account) => ({
        id: account.id,
        name: account.accountName,
        connectedBy: account.connectedBy,
        connectedAt: account.connectedAt.toISOString(),
        readAt: account.readAt.toISOString(),
        paused: account.suspendedAt !== null,
        manageUrl: settings && manageUrl(settings, account),
      })),
      repositories: repositories.map((repository) => ({
        ...repository,
        projects: usedBy.get(repository.id) ?? [],
      })),
    };
  });
}

/** Uninstalls the app on GitHub too, so that Kaj can't read there any more. */
export async function disconnect(ctx: Ctx, id: string) {
  requirePermission(ctx, 'workspace.integrations');
  const [row] = await withWorkspace(ctx, (tx) =>
    tx
      .select({ installationId: githubInstallations.installationId })
      .from(githubInstallations)
      .where(and(eq(githubInstallations.id, id), isNull(githubInstallations.removedAt))),
  );
  if (!row) throw notFound('This GitHub account');
  if (githubSettings()) await whileWaiting(() => uninstall(row.installationId));
  await withWorkspace(ctx, async (tx) => {
    // GitHub's own message about it may have been faster.
    const removed = await markRemoved(tx, id);
    if (!removed) return;
    await record(tx, ctx, {
      action: 'workspace.github_disconnected',
      oldValue: { account: removed.accountName },
    });
  });
}

/** Replaces the list of repositories that a project uses. */
export async function chooseRepositories(
  ctx: Ctx,
  key: string,
  body: z.infer<typeof chooseRepositoriesBody>,
) {
  requirePermission(ctx, 'workspace.integrations');
  const ids = [...new Set(body.repositories)];
  await withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key, { lock: true });
    const wanted = await tx
      .select({
        id: githubRepositories.id,
        name: githubRepositories.name,
        githubId: githubRepositories.githubId,
      })
      .from(githubRepositories)
      .where(and(inArray(githubRepositories.id, ids), isNull(githubRepositories.removedAt)));
    if (wanted.length < ids.length) {
      throw invalid({ repositories: 'Choose from the repositories that Kaj may read.' });
    }
    const before = await tx
      .select({ id: githubRepositories.id, name: githubRepositories.name })
      .from(projectRepositories)
      .innerJoin(githubRepositories, eq(githubRepositories.id, projectRepositories.repositoryId))
      // One that Kaj can't read now isn't in the list that the admin sees, so it stays as it was.
      .where(
        and(eq(projectRepositories.projectId, project.id), isNull(githubRepositories.removedAt)),
      );
    const had = new Set(before.map((one) => one.id));
    const added = wanted.filter((one) => !had.has(one.id));
    const dropped = before.filter((one) => !ids.includes(one.id));
    if (added.length + dropped.length === 0) return;
    await tx.delete(projectRepositories).where(
      and(
        eq(projectRepositories.projectId, project.id),
        inArray(
          projectRepositories.repositoryId,
          dropped.map((one) => one.id),
        ),
      ),
    );
    if (added.length > 0) {
      await tx.insert(projectRepositories).values(
        added.map((one) => ({
          workspaceId: ctx.workspaceId,
          projectId: project.id,
          repositoryId: one.id,
        })),
      );
    }
    // Also when another project uses it already, because this project's keys weren't looked for.
    for (const { githubId } of added) {
      await addJobOnce(tx, ctx.workspaceId, repositoryJob, { repository: githubId });
    }
    const names = (list: { name: string }[]) => list.map((one) => one.name).sort();
    await record(tx, ctx, {
      projectId: project.id,
      action: 'development.repositories',
      oldValue: { repositories: names(before) },
      newValue: { repositories: names(wanted) },
    });
  });
}
