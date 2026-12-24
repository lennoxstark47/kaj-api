export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** For anything the person can't know exists. Never say why. */
export const notFound = (what = 'This') =>
  new AppError(404, 'not_found', `${what} doesn't exist, or you don't have access to it.`);

export const forbidden = (permission: string) =>
  new AppError(403, 'forbidden', "Your role doesn't allow this.", { permission });

export const conflict = (code: string, message: string, details = {}) =>
  new AppError(409, code, message, details);

export const invalid = (fields: Record<string, string>) =>
  new AppError(400, 'invalid_request', Object.values(fields)[0] ?? 'Check the request.', {
    fields,
  });

export const tooMany = (
  seconds: number,
  message = 'Too many attempts. Wait a few minutes, then try again.',
) => new AppError(429, 'too_many_attempts', message, { retryAfterSeconds: seconds });

/** The name of the unique rule that an insert or update broke, if that is what went wrong. */
export function brokenUniqueRule(error: unknown): string | undefined {
  const cause = (error as { cause?: unknown }).cause ?? error;
  const { code, constraint } = cause as { code?: string; constraint?: string };
  return code === '23505' ? constraint : undefined;
}
