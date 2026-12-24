import { AppError, invalid } from '../services/errors.js';
import { log, safeError } from './log.js';

/** What to tell the caller. Anything unexpected is logged without its message, and shown as a 500. */
export function toAppError(error: unknown, requestId: string): AppError {
  if (error instanceof AppError) return error;
  const { type, status } = error as { type?: string; status?: number };
  if (type === 'entity.parse.failed') return invalid({ body: 'Send valid JSON' });
  if (type === 'entity.too.large') {
    return new AppError(413, 'too_large', 'This is too much to send at once.');
  }
  if (status && status >= 400 && status < 500) {
    return new AppError(status, 'bad_request', 'Check the request.');
  }
  log.error({ requestId, ...safeError(error) }, 'request failed');
  return new AppError(500, 'server_error', 'Something went wrong. Try again in a moment.');
}
