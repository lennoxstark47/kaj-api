import { pathToFileURL } from 'node:url';
import { config, loadEnvFile } from './config.js';
import { connect, disconnect } from './db/client.js';
import { assertPoliciesApply } from './db/safety.js';
import { createApp } from './http/app.js';
import { log, safeError } from './http/log.js';
import { forgetOldAnswers } from './services/ai/answers.js';
import { readCatalogue } from './services/ai/catalogue.js';
import { forgetOldRuns } from './services/automation/log.js';
import { eraseOldFiles, mostFileBytes } from './services/files/attachments.js';
import { everyHour } from './services/hourly.js';
import { forgetOldMessages } from './services/github/receive.js';
import { askForMissedMessages } from './services/github/missed.js';
import { planPastTries } from './services/github/past-tries.js';
import { readOldAgain } from './services/github/pull-requests.js';
import { githubSettings } from './services/github/settings.js';
import { jobKinds } from './services/job-kinds.js';
import { removeFinishedJobs, startWorker } from './services/jobs.js';
import { canSendMail, onMailFailure } from './services/mail.js';
import { forgetOldDrafts, onDraftProblem } from './services/project-drafts/drafts.js';
import { forgetOldImports } from './services/project-moves/imports.js';
import { fillAllDays } from './services/sprint-days.js';

export async function startServer() {
  const pool = connect(config().DATABASE_URL);
  await assertPoliciesApply(pool);
  if (!canSendMail()) {
    log.warn('SMTP_URL is not set: people who forget their password cannot reset it.');
  }
  if (mostFileBytes() === null) {
    log.warn('S3_BUCKET and ATTACHMENTS_DIR are not set: people cannot attach files to issues.');
  }
  const app = createApp();
  const failed = (what: string) => (error: unknown) => log.error(safeError(error), what);
  const stopHourly = [
    everyHour(fillAllDays, failed('could not save the daily sprint figures')),
    everyHour(forgetOldRuns, failed('could not forget what rules did 90 days ago')),
    everyHour(forgetOldAnswers, failed('could not forget what AI answered 30 days ago')),
    everyHour(forgetOldDrafts, failed('could not forget drafts of projects after 7 days')),
    everyHour(forgetOldImports, failed('could not forget imported files after a day')),
    everyHour(eraseOldFiles, failed('could not erase old attachments')),
    everyHour(readCatalogue, failed('could not read the list of AI models')),
    everyHour(removeFinishedJobs, failed('could not remove finished jobs')),
  ];
  if (githubSettings()) {
    stopHourly.push(
      everyHour(forgetOldMessages, failed('could not forget old GitHub messages')),
      everyHour(askForMissedMessages, failed('could not ask GitHub for missed messages')),
      everyHour(readOldAgain, failed('could not plan to read GitHub again')),
      everyHour(planPastTries, failed('could not plan to read earlier results on GitHub')),
    );
  }
  onDraftProblem(failed('could not draft a project'));
  onMailFailure((failure) => log.warn(failure.message));
  const stopWorker = startWorker(jobKinds, (error, job) =>
    log.error({ ...safeError(error), job }, 'a job went wrong'),
  );
  return new Promise<{ close: () => Promise<void> }>((resolve, reject) => {
    const server = app.listen(config().PORT, (error?: Error) => {
      if (error) return reject(error);
      log.info({ port: config().PORT }, 'Kaj API is ready');
      resolve({
        close: async () => {
          for (const stop of stopHourly) stop();
          await Promise.all([new Promise((done) => server.close(done)), stopWorker()]);
          await disconnect();
        },
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadEnvFile();
  try {
    const running = await startServer();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => void running.close().then(() => process.exit(0)));
    }
  } catch (error) {
    // These are our own messages, or a connection failure. Neither holds customer data.
    log.fatal(error instanceof Error ? error.message : 'Kaj could not start');
    process.exit(1);
  }
}
