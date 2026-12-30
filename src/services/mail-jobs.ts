import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config.js';
import { withWorkspace, type Tx } from '../db/client.js';
import { invitations, workspaces } from '../db/schema.js';
import { maxAttempts, type AnyJobKind, type Job, type JobKind } from './jobs.js';
import { lockFor } from './locked.js';
import { inOrder, MailNotSent, sendMail, tellFailure, type Mail } from './mail.js';

/*
 * Every email leaves through a job, so that a mail service that is away delays it and doesn't lose it.
 * The one-time link is kept encrypted until then, and forgotten once the email is sent or has no more
 * use. A job can run twice, so someone may get the same email twice, with the same link.
 */

const links = lockFor('kaj emailed link v1');
const invitationOwner = (workspaceId: string, email: string) => `${workspaceId} ${email}`;
export const lockInvitationToken = (token: string, workspaceId: string, email: string) =>
  links.lock(token, invitationOwner(workspaceId, email));
export const lockResetToken = (token: string, email: string) => links.lock(token, email);

/** After the #, so the token never reaches a server log. */
export const invitationUrl = (token: string) => `${config().KAJ_URL}/invite#${token}`;

/** The service that took it, or null when trying again is no use. */
async function send(job: Job, mail: Mail, first: string | null) {
  try {
    return await sendMail(mail, inOrder(first));
  } catch (error) {
    const last = job.attempt >= maxAttempts;
    if (error instanceof MailNotSent && (error.hopeless || last)) {
      tellFailure(error);
      return null;
    }
    throw error;
  }
}

const inside = <T>(job: Job, fn: (tx: Tx) => Promise<T>) =>
  withWorkspace({ workspaceId: job.workspaceId, userId: null }, fn);

export const invitationMail: JobKind<{ invitation: string }> = {
  name: 'mail.invitation',
  payload: z.object({ invitation: z.uuid() }),
  async run(job, { invitation }) {
    const [found] = await inside(job, (tx) =>
      tx
        .select({
          email: invitations.email,
          link: invitations.linkLocked,
          expiresAt: invitations.expiresAt,
          workspaceName: workspaces.name,
          first: workspaces.mailService,
        })
        .from(invitations)
        .innerJoin(workspaces, eq(workspaces.id, invitations.workspaceId))
        .where(and(eq(invitations.id, invitation), isNull(invitations.acceptedAt))),
    );
    // Withdrawn, accepted, or sent by the job of a newer link.
    if (!found?.link) return;
    const { email, link, workspaceName } = found;
    const token =
      found.expiresAt > new Date()
        ? links.unlock(link, invitationOwner(job.workspaceId, email))
        : null;
    const by = token
      ? await send(
          job,
          {
            to: email,
            subject: `Join ${workspaceName} on Kaj`,
            text: `You are invited to join ${workspaceName} on Kaj.\n\nAccept the invitation: ${invitationUrl(token)}\n\nThe link works once, for seven days.`,
          },
          found.first,
        )
      : null;
    await inside(job, (tx) =>
      tx
        .update(invitations)
        .set({ linkLocked: null, emailState: by ? 'sent' : 'failed', emailedBy: by?.name ?? null })
        // Not if they were invited again meanwhile: that link still has to go.
        .where(and(eq(invitations.id, invitation), eq(invitations.linkLocked, link))),
    );
  },
};

/** Saved by password_reset_create, in a workspace of the person, because every job needs one. */
export const passwordResetMail: JobKind<{ reset: string }> = {
  name: 'mail.password_reset',
  payload: z.object({ reset: z.uuid() }),
  async run(job, { reset }) {
    const { rows } = await inside(job, (tx) =>
      tx.execute<{ email: string; link: string }>(
        sql`select * from password_reset_to_send(${reset})`,
      ),
    );
    const found = rows[0];
    // Used, expired or replaced by a newer link: then there is only the old one to forget.
    const token = found && links.unlock(found.link, found.email);
    if (token) {
      const text = [
        'Someone asked to reset the password for your Kaj account.',
        '',
        `Choose a new password: ${config().KAJ_URL}/reset-password#${token}`,
        '',
        'The link works once, for one hour. If this was not you, ignore this email. Your password has not changed.',
      ].join('\n');
      // A person can be in several workspaces, so the server's own order counts.
      await send(job, { to: found.email, subject: 'Choose a new Kaj password', text }, null);
    }
    await inside(job, (tx) => tx.execute(sql`select password_reset_sent(${reset})`));
  },
};

export const mailJobs: AnyJobKind[] = [invitationMail, passwordResetMail];
