import { z } from 'zod';
import type { JobName } from '../jobs.js';

/*
 * What a message from GitHub leads to. A message is only a hint: each job asks GitHub how things are
 * now, so messages that come late, twice or in the wrong order do no harm. Numbers are GitHub's own.
 * How each is done is in jobs.ts.
 */

const number = z.number().int().positive();
export const commitNumber = z.string().regex(/^[0-9a-f]{40,64}$/);

/** Reads one pull request again. */
export const pullRequestJob: JobName<{ repository: number; number: number }> = {
  name: 'github.pull_request',
  payload: z.strictObject({ repository: number, number }),
};

/** Reads the checks of a commit again, for the pull requests that end with it. */
export const checksJob: JobName<{ repository: number; commit: string }> = {
  name: 'github.checks',
  payload: z.strictObject({ repository: number, commit: commitNumber }),
};

/** Reads how the earlier commits of a pull request did, once. */
export const triesJob: JobName<{ repository: number; number: number }> = {
  name: 'github.tries',
  payload: z.strictObject({ repository: number, number }),
};

/** Looks through a repository's open pull requests, for ones that belong to an issue. */
export const repositoryJob: JobName<{ repository: number }> = {
  name: 'github.repository',
  payload: z.strictObject({ repository: number }),
};

/** Reads an installation again: its account, its repositories, and whether it still exists. */
export const installationJob: JobName<{ installation: number }> = {
  name: 'github.installation',
  payload: z.strictObject({ installation: number }),
};
