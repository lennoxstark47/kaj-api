import { eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { config } from '../config.js';
import type { updateMeBody, workspaceSummary } from '../contract/index.js';
import { database, withUser, type Database, type Tx } from '../db/client.js';
import { users } from '../db/schema.js';
import type { Session } from './context.js';
import { AppError } from './errors.js';
import { canSendMail, sendMail } from './mail.js';
import { limits } from './rate-limit.js';
import { checkPassword, hashPassword, hashToken, newToken } from './secrets.js';

const day = 24 * 60 * 60 * 1000;
export const sessionLifetimeMs = 30 * day;
const resetLifetimeMs = 60 * 60 * 1000;

export async function startSession(userId: string, db: Database | Tx = database()) {
  const token = newToken();
  const expires = new Date(Date.now() + sessionLifetimeMs).toISOString();
  await db.execute(sql`select session_create(${userId}, ${hashToken(token)}, ${expires})`);
  return token;
}

/** Returns the person's id if the password is right. Counts wrong tries by address and account. */
export async function verifyPassword(email: string, password: string, address: string) {
  // Count before checking, so many tries sent together are all counted.
  limits.passwordByAddress.take(address);
  limits.passwordByAccount.take(email);
  const { rows } = await database().execute<{ user_id: string; password_hash: string }>(
    sql`select * from user_for_sign_in(${email})`,
  );
  if (!(await checkPassword(password, rows[0]?.password_hash))) return null;
  limits.passwordByAccount.clear(email);
  return rows[0]!.user_id;
}

export async function signIn(email: string, password: string, address: string) {
  const userId = await verifyPassword(email, password, address);
  if (!userId) {
    throw new AppError(401, 'wrong_credentials', 'The email or password is wrong. Try again.');
  }
  return startSession(userId);
}

export async function signOut(token: string) {
  await database().execute(sql`select session_delete(${hashToken(token)})`);
}

export async function listMyWorkspaces(session: Session) {
  const { rows } = await database().execute<z.infer<typeof workspaceSummary>>(
    sql`select * from user_workspaces(${session.userId})`,
  );
  return rows;
}

export async function updateMe(session: Session, changes: z.infer<typeof updateMeBody>) {
  const [row] = await withUser(session.userId, (tx) =>
    tx
      .update(users)
      .set(changes)
      .where(eq(users.id, session.userId))
      .returning({ id: users.id, email: users.email, name: users.name, theme: users.theme }),
  );
  return row!;
}

/**
 * Emails a link that sets a new password. Says nothing about whether the address has an account:
 * the caller answers the same way, without waiting for the email.
 */
export function requestPasswordReset(email: string, address: string): Promise<void> {
  if (!canSendMail()) {
    throw new AppError(
      503,
      'email_unavailable',
      "This Kaj server can't send email yet. Ask the person who runs it to set up email.",
    );
  }
  limits.resetByAddress.take(address);
  limits.resetByAccount.take(email);
  return sendResetLink(email);
}

async function sendResetLink(email: string) {
  const token = newToken();
  const expires = new Date(Date.now() + resetLifetimeMs).toISOString();
  const { rows } = await database().execute<{ found: boolean }>(
    sql`select password_reset_create(${email}, ${hashToken(token)}, ${expires}) as found`,
  );
  if (!rows[0]?.found) return;
  await sendMail({
    to: email,
    subject: 'Choose a new Kaj password',
    text: [
      'Someone asked to reset the password for your Kaj account.',
      '',
      `Choose a new password: ${config().KAJ_URL}/reset-password#${token}`,
      '',
      'The link works once, for one hour. If this was not you, ignore this email. Your password has not changed.',
    ].join('\n'),
  });
}

const deadLink = () =>
  new AppError(410, 'link_not_valid', 'This link has expired or was already used.');

export async function checkResetLink(token: string, address: string) {
  limits.linkByAddress.take(address);
  const { rows } = await database().execute<{ valid: boolean }>(
    sql`select password_reset_valid(${hashToken(token)}) as valid`,
  );
  if (!rows[0]?.valid) throw deadLink();
}

export async function resetPassword(token: string, password: string, address: string) {
  await checkResetLink(token, address);
  const { rows } = await database().execute<{ used: boolean }>(
    sql`select password_reset_use(${hashToken(token)}, ${await hashPassword(password)}) as used`,
  );
  if (!rows[0]?.used) throw deadLink();
}
