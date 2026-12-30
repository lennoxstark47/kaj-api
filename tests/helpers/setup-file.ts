import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, inject } from 'vitest';

/**
 * Three ports for each test file, for its stand-ins for GitHub and OpenRouter. They are below 32768, where no system
 * hands out ports by itself. One that was merely free a moment ago could be taken by then, because
 * the tests open thousands of servers for an instant.
 */
const ownPort = inject('firstPort') + 3 * Number(process.env.VITEST_WORKER_ID);

Object.assign(process.env, {
  NODE_ENV: 'test',
  KAJ_URL: 'http://localhost:5173',
  KAJ_SECRET: 'test-only-secret-0123456789-0123456789',
  DATABASE_URL: inject('db').app,
  MAIL_OUTBOX_DIR: inject('mailDir'),
  LOG_LEVEL: 'silent',
  SMTP_URL: '',
  SMTP_BACKUP_URL: '',
  S3_BUCKET: '',
  ATTACHMENTS_CDN_URL: '',
  ATTACHMENTS_DIR: join(inject('mailDir'), '..', 'files'),
  MAIL_FROM: '',
  GITHUB_APP_ID: '4242',
  GITHUB_APP_SLUG: 'kaj-test',
  GITHUB_PRIVATE_KEY: Buffer.from(inject('githubKey')).toString('base64'),
  GITHUB_CLIENT_ID: 'Iv1.test',
  GITHUB_CLIENT_SECRET: 'test-only-client-secret',
  GITHUB_WEBHOOK_SECRET: 'test-only-webhook-secret',
  // Nothing listens here until a test starts tests/helpers/github.ts, so none can reach GitHub.
  GITHUB_URL: `http://127.0.0.1:${ownPort}`,
  GITHUB_API_URL: `http://127.0.0.1:${ownPort + 1}`,
  // The same for tests/helpers/fake-openrouter.ts. No test spends money.
  OPENROUTER_URL: `http://127.0.0.1:${ownPort + 2}`,
});

const { connect, disconnect } = await import('../../src/db/client.js');
const { clearLimits } = await import('../../src/services/rate-limit.js');

beforeAll(() => {
  connect(inject('db').app);
});
beforeEach(() => clearLimits());
afterAll(() => disconnect());
