import type { AnyJobKind, JobKind } from '../jobs.js';
import { refreshInstallation } from './installations.js';
import { checksJob, installationJob, pullRequestJob, repositoryJob } from './kinds.js';
import { refreshChecks, refreshPullRequest, refreshRepository } from './pull-requests.js';

/** Checks that each job gets what its kind says. */
const job = <P extends Record<string, string | number>>(kind: JobKind<P>): AnyJobKind => kind;

export const githubJobs: AnyJobKind[] = [
  job({ ...pullRequestJob, run: refreshPullRequest }),
  job({ ...checksJob, run: refreshChecks }),
  job({ ...repositoryJob, run: refreshRepository }),
  job({
    ...installationJob,
    run: (one, payload) => refreshInstallation(one, payload.installation),
  }),
];
