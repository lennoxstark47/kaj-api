import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { config } from '../config.js';

type Mail = { to: string; subject: string; text: string };

/**
 * The proxy in front of Kaj gives up after 60 seconds. A mail server that can't be
 * reached must fail well before that, so the person still gets an answer.
 */
const mailDeadlineMs = 30_000;

export const canSendMail = () => Boolean(config().SMTP_URL || config().MAIL_OUTBOX_DIR);

/** Throws if the mail can't be sent. Callers decide what that means for the person. */
export async function sendMail(mail: Mail) {
  const { SMTP_URL, MAIL_FROM, MAIL_OUTBOX_DIR } = config();
  if (SMTP_URL) {
    await sendBySmtp(SMTP_URL, { from: MAIL_FROM, ...mail });
  } else if (MAIL_OUTBOX_DIR) {
    await mkdir(MAIL_OUTBOX_DIR, { recursive: true });
    const file = join(MAIL_OUTBOX_DIR, `${Date.now()}-${randomUUID()}.json`);
    await writeFile(file, JSON.stringify(mail, null, 2));
  } else {
    throw new Error('No mail server is set');
  }
}

/** Exported for the tests, which use a shorter deadline. */
export async function sendBySmtp(
  url: string,
  mail: Mail & { from?: string },
  deadlineMs = mailDeadlineMs,
) {
  const step = Math.min(10_000, deadlineMs);
  const transport = nodemailer.createTransport({
    url,
    connectionTimeout: step,
    greetingTimeout: step,
    socketTimeout: step,
  });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The mail server took too long')), deadlineMs);
  });
  try {
    await Promise.race([transport.sendMail(mail), deadline]);
  } finally {
    clearTimeout(timer);
    transport.close();
  }
}
