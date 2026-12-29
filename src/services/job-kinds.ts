import { automationJobs } from './automation/running.js';
import { githubJobs } from './github/jobs.js';
import type { AnyJobKind } from './jobs.js';

/** Every kind of job in Kaj. */
export const jobKinds: AnyJobKind[] = [...githubJobs, ...automationJobs];
