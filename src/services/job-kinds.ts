import { checksJob, installationJob, pullRequestJob } from './github/jobs.js';
import type { AnyJobKind } from './jobs.js';

/** Every kind of job in Kaj. */
export const jobKinds: AnyJobKind[] = [pullRequestJob, checksJob, installationJob];
