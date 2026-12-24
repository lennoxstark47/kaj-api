import { afterAll, beforeAll, beforeEach, inject } from 'vitest';

Object.assign(process.env, {
  NODE_ENV: 'test',
  KAJ_URL: 'http://localhost:5173',
  KAJ_SECRET: 'test-only-secret-0123456789-0123456789',
  DATABASE_URL: inject('db').app,
  MAIL_OUTBOX_DIR: inject('mailDir'),
  LOG_LEVEL: 'silent',
  SMTP_URL: '',
  MAIL_FROM: '',
});

const { connect, disconnect } = await import('../../src/db/client.js');
const { clearLimits } = await import('../../src/services/rate-limit.js');

beforeAll(() => {
  connect(inject('db').app);
});
beforeEach(() => clearLimits());
afterAll(() => disconnect());
