import { pino } from 'pino';
import { GithubError } from '../services/github/api.js';
import { S3Error } from '../services/files/s3.js';
import { OpenRouterError } from '../services/ai/errors.js';
import { MailNotSent } from '../services/mail.js';

export const log = pino({ level: process.env.LOG_LEVEL ?? 'info' });

/**
 * What is safe to log about an unexpected error. Database errors carry the values that were sent,
 * which can be names, passwords or issue text, so messages are left out.
 */
export function safeError(error: unknown) {
  const { name, stack, cause } = (error ?? {}) as {
    name?: string;
    stack?: string;
    cause?: unknown;
  };
  const db = (cause ?? error ?? {}) as { code?: string; constraint?: string; table?: string };
  return {
    errorName: name,
    // Holds only the status and the kind of request.
    github: error instanceof GithubError ? error.message : undefined,
    openrouter: error instanceof OpenRouterError ? error.message : undefined,
    s3: error instanceof S3Error ? error.message : undefined,
    // Holds the names of the services and their codes.
    mail: error instanceof MailNotSent ? error.message : undefined,
    code: db.code,
    constraint: db.constraint,
    table: db.table,
    at: stack
      ?.split('\n')
      .filter((line) => /^\s+at /.test(line))
      .slice(0, 8),
  };
}
