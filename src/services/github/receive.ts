import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { database, withFoundWorkspace, type Tx } from '../../db/client.js';
import { invalid } from '../errors.js';
import { addJobOnce } from '../jobs.js';
import { checksJob, commitNumber, installationJob, pullRequestJob } from './kinds.js';

/*
 * Messages from GitHub, after their signature was checked. Only numbers are taken from a message.
 * What they are about is asked for later, by a job.
 */

const id = z.number().int().positive();
const from = { installation: z.object({ id }), repository: z.object({ id }) };
const commit = z.object({ head_sha: commitNumber });

const pullRequest = z.object({ ...from, pull_request: z.object({ number: id }) });
const checkRun = z.object({ ...from, check_run: commit });
const checkSuite = z.object({ ...from, check_suite: commit });
const installation = z.object({
  action: z.string(),
  // An enterprise has a slug in place of a login.
  installation: z.object({
    id,
    account: z.object({ login: z.string().optional(), slug: z.string().optional() }),
  }),
  sender: z.object({ id }),
  // Who had asked for it, when an owner approved a request.
  requester: z.object({ id }).nullish(),
});

type Plan = {
  installation: number;
  addJob: (tx: Tx, workspaceId: string) => Promise<void>;
  /** The app was just installed, by whom, and who had asked for it. */
  installed?: { account: string; by: number; askedBy: number | null };
};

/** What to do about a message, or nothing for events that Kaj doesn't use. */
function planFor(event: string, message: unknown): Plan | null {
  switch (event) {
    case 'pull_request':
    case 'pull_request_review': {
      const { installation, repository, pull_request } = pullRequest.parse(message);
      const payload = { repository: repository.id, number: pull_request.number };
      return {
        installation: installation.id,
        addJob: (tx, workspaceId) => addJobOnce(tx, workspaceId, pullRequestJob, payload),
      };
    }
    // Always by commit. GitHub leaves out the pull request when it comes from a fork.
    case 'check_run':
    case 'check_suite': {
      const { installation, repository, head_sha } =
        event === 'check_run'
          ? flat(checkRun.parse(message), 'check_run')
          : flat(checkSuite.parse(message), 'check_suite');
      const payload = { repository, commit: head_sha };
      return {
        installation,
        addJob: (tx, workspaceId) => addJobOnce(tx, workspaceId, checksJob, payload),
      };
    }
    case 'installation':
    case 'installation_repositories': {
      const { action, installation: which, sender, requester } = installation.parse(message);
      return {
        installation: which.id,
        addJob: (tx, workspaceId) =>
          addJobOnce(tx, workspaceId, installationJob, { installation: which.id }),
        ...(event === 'installation' && action === 'created'
          ? {
              installed: {
                account: which.account.login ?? which.account.slug ?? '',
                by: sender.id,
                askedBy: requester?.id ?? null,
              },
            }
          : {}),
      };
    }
    default:
      return null;
  }
}

function flat<K extends string>(
  message: { installation: { id: number }; repository: { id: number } } & Record<
    K,
    { head_sha: string }
  >,
  key: K,
) {
  return {
    installation: message.installation.id,
    repository: message.repository.id,
    head_sha: message[key].head_sha,
  };
}

/** Saves a message's number and the job it leads to, together. A repeated message does nothing. */
export async function receiveMessage(delivery: string, event: string, message: unknown) {
  let plan: Plan | null;
  try {
    plan = planFor(event, message);
  } catch {
    throw invalid({ body: 'This is not a message that Kaj understands.' });
  }
  if (!plan) return;
  const { addJob, installation, installed } = plan;
  await withFoundWorkspace(async (tx) => {
    const { rows } = await tx.execute<{ workspace_id: string | null }>(
      sql`select github_receive(${delivery}, ${installation}, ${installed?.account ?? null}, ${installed?.by ?? null}, ${installed?.askedBy ?? null}) as workspace_id`,
    );
    return rows[0]!.workspace_id;
  }, addJob);
}

/** Message numbers after a week, and installations nobody connected after a day, or 30 if asked for. */
export async function forgetOldMessages() {
  await database().execute(sql`select github_forget()`);
}
