import { pathToFileURL } from 'node:url';
import { config, loadEnvFile } from './config.js';
import { connect, disconnect } from './db/client.js';
import { assertPoliciesApply } from './db/safety.js';
import { createApp } from './http/app.js';
import { log, safeError } from './http/log.js';
import { canSendMail } from './services/mail.js';
import { keepDaysFilled } from './services/sprint-days.js';

export async function startServer() {
  const pool = connect(config().DATABASE_URL);
  await assertPoliciesApply(pool);
  if (!canSendMail()) {
    log.warn('SMTP_URL is not set: people who forget their password cannot reset it.');
  }
  const app = createApp();
  const stopFilling = keepDaysFilled((error) =>
    log.error(safeError(error), 'could not save the daily sprint figures'),
  );
  return new Promise<{ close: () => Promise<void> }>((resolve, reject) => {
    const server = app.listen(config().PORT, (error?: Error) => {
      if (error) return reject(error);
      log.info({ port: config().PORT }, 'Kaj API is ready');
      resolve({
        close: async () => {
          stopFilling();
          await new Promise((done) => server.close(done));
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
