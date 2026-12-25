import { z } from 'zod';
import type { JobKind } from '../jobs.js';
import { refreshInstallation } from './installations.js';

/*
 * What a message from GitHub leads to. A message is only a hint: each job asks GitHub how things are
 * now, so messages that come late, twice or in the wrong order do no harm. Numbers are GitHub's own.
 */

const number = z.number().int().positive();
export const commitNumber = z.string().regex(/^[0-9a-f]{40,64}$/);

/** Reads one pull request again. */
export const pullRequestJob: JobKind<{ repository: number; number: number }> = {
  name: 'github.pull_request',
  payload: z.strictObject({ repository: number, number }),
  run: async () => {
    // Task 6.4.
  },
};

/** Reads the checks of a commit again, for the pull requests that end with it. */
export const checksJob: JobKind<{ repository: number; commit: string }> = {
  name: 'github.checks',
  payload: z.strictObject({ repository: number, commit: commitNumber }),
  run: async () => {
    // Task 6.4.
  },
};

/** Reads an installation again: its account, its repositories, and whether it still exists. */
export const installationJob: JobKind<{ installation: number }> = {
  name: 'github.installation',
  payload: z.strictObject({ installation: number }),
  run: (job, { installation }) => refreshInstallation(job, installation),
};
