import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { withWorkspace, type Tx } from '../../db/client.js';
import { githubInstallations, githubRepositories, projectRepositories } from '../../db/schema.js';
import { record } from '../activity.js';
import { addJobOnce, type Job } from '../jobs.js';
import {
  appToken,
  askAsInstallation,
  askGithub,
  forgetToken,
  GithubError,
  readAnswer,
  requireSettings,
} from './api.js';
import { repositoryJob } from './kinds.js';
import { githubSettings } from './settings.js';

/* What Kaj knows about a GitHub account that was connected, and keeping that up to date. */

const installationAnswer = z.object({
  // An enterprise has a slug in place of a login.
  account: z
    .object({ login: z.string().optional(), slug: z.string().optional() })
    .transform(({ login, slug }) => login ?? slug)
    .pipe(z.string()),
  target_type: z.string(),
  suspended_at: z.coerce.date().nullable(),
});
const repositoriesAnswer = z.object({
  repositories: z.array(
    z.object({ id: z.number().int(), full_name: z.string(), private: z.boolean() }),
  ),
});

type FoundRepository = { githubId: number; name: string; private: boolean };
export type FoundInstallation = {
  accountName: string;
  accountType: string;
  suspendedAt: Date | null;
  /** Empty while the account has paused Kaj, because it can't be read then. */
  repositories: FoundRepository[] | null;
  /** From before it was asked for, so that an older answer never replaces a newer one. */
  readAt: Date;
};

const perPage = 100;
const mostPages = 100;

async function readRepositories(installation: number) {
  const what = 'list repositories';
  const all: FoundRepository[] = [];
  for (let page = 1; page <= mostPages; page += 1) {
    const response = await askAsInstallation(installation, {
      what,
      path: `/installation/repositories?per_page=${perPage}&page=${page}`,
    });
    const { repositories } = readAnswer(repositoriesAnswer, await response.json(), what);
    for (const one of repositories) {
      all.push({ githubId: one.id, name: one.full_name, private: one.private });
    }
    if (repositories.length < perPage) break;
  }
  return all;
}

const asApp = (installation: number, what: string, method: 'GET' | 'DELETE') =>
  askGithub({
    what,
    path: `/app/installations/${installation}`,
    token: appToken(requireSettings()),
    method,
  }).catch((error: unknown) => {
    if (error instanceof GithubError && error.status === 404) return null;
    throw error;
  });

/** How an installation is now, according to GitHub. Empty when it was uninstalled. */
export async function readInstallation(installation: number): Promise<FoundInstallation | null> {
  const readAt = new Date();
  const what = 'describe an installation';
  const response = await asApp(installation, what, 'GET');
  if (!response) return null;
  const found = readAnswer(installationAnswer, await response.json(), what);
  return {
    accountName: found.account,
    accountType: found.target_type,
    suspendedAt: found.suspended_at,
    repositories: found.suspended_at ? null : await readRepositories(installation),
    readAt,
  };
}

/** Uninstalls the app from the account. It doesn't matter if that has already happened. */
export async function uninstall(installation: number) {
  await asApp(installation, 'uninstall', 'DELETE');
  forgetToken(installation);
}

/** Saves what GitHub said. The row must be locked, or new in this transaction. */
export async function saveInstallation(
  tx: Tx,
  row: { id: string; workspaceId: string },
  found: FoundInstallation,
) {
  const { repositories, ...values } = found;
  await tx.update(githubInstallations).set(values).where(eq(githubInstallations.id, row.id));
  if (!repositories) {
    // Whatever happens while it is paused is missed, so everything is read again afterwards.
    await tx
      .update(githubRepositories)
      .set({ readAt: null })
      .where(eq(githubRepositories.githubInstallationId, row.id));
    return;
  }
  for (let start = 0; start < repositories.length; start += 1000) {
    await tx
      .insert(githubRepositories)
      .values(
        repositories.slice(start, start + 1000).map((repository) => ({
          workspaceId: row.workspaceId,
          githubInstallationId: row.id,
          ...repository,
        })),
      )
      // Renamed, moved to another account, or readable again.
      .onConflictDoUpdate({
        target: [githubRepositories.workspaceId, githubRepositories.githubId],
        set: {
          githubInstallationId: sql`excluded.github_installation_id`,
          name: sql`excluded.name`,
          private: sql`excluded.private`,
          removedAt: null,
        },
      });
  }
  const stillThere = repositories.map((repository) => repository.githubId);
  await removeRepositories(
    tx,
    row.id,
    sql`${githubRepositories.githubId} <> all(${sql.param(stillThere)}::bigint[])`,
  );
  const unread = await tx
    .selectDistinct({ repository: githubRepositories.githubId })
    .from(githubRepositories)
    .innerJoin(projectRepositories, eq(projectRepositories.repositoryId, githubRepositories.id))
    .where(
      and(
        eq(githubRepositories.githubInstallationId, row.id),
        isNull(githubRepositories.removedAt),
        isNull(githubRepositories.readAt),
      ),
    );
  for (const payload of unread) await addJobOnce(tx, row.workspaceId, repositoryJob, payload);
}

const removeRepositories = (tx: Tx, installationId: string, which = sql`true`) =>
  tx
    .update(githubRepositories)
    .set({ removedAt: new Date(), readAt: null })
    .where(
      and(
        eq(githubRepositories.githubInstallationId, installationId),
        isNull(githubRepositories.removedAt),
        which,
      ),
    );

/** Keeps everything that came from it, but nothing is read any more. Says whether it was connected. */
export async function markRemoved(tx: Tx, id: string) {
  const [removed] = await tx
    .update(githubInstallations)
    .set({ removedAt: new Date() })
    .where(and(eq(githubInstallations.id, id), isNull(githubInstallations.removedAt)))
    .returning({ accountName: githubInstallations.accountName });
  if (removed) await removeRepositories(tx, id);
  return removed;
}

/** The job after a message about an installation, or about which repositories it has. */
export async function refreshInstallation(
  job: Pick<Job, 'id' | 'workspaceId'>,
  installation: number,
) {
  if (!githubSettings()) return;
  const readAt = new Date();
  const found = await readInstallation(installation);
  await withWorkspace({ workspaceId: job.workspaceId, userId: null }, async (tx) => {
    const [row] = await tx
      .select()
      .from(githubInstallations)
      .where(
        and(
          eq(githubInstallations.installationId, installation),
          isNull(githubInstallations.removedAt),
        ),
      )
      .for('update');
    if (!row || row.readAt > readAt) return;
    if (found) return saveInstallation(tx, row, found);
    await markRemoved(tx, row.id);
    const connector = {
      workspaceId: job.workspaceId,
      userId: row.connectedBy,
      accessTokenId: null,
      requestId: job.id,
    };
    await record(tx, connector, {
      action: 'workspace.github_disconnected',
      githubInstallationId: row.id,
      oldValue: { account: row.accountName },
    });
  });
}
