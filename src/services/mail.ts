import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { config } from '../config.js';

type Mail = { to: string; subject: string; text: string };

export const canSendMail = () => Boolean(config().SMTP_URL || config().MAIL_OUTBOX_DIR);

/** Throws if the mail can't be sent. Callers decide what that means for the person. */
export async function sendMail(mail: Mail) {
  const { SMTP_URL, MAIL_FROM, MAIL_OUTBOX_DIR } = config();
  if (SMTP_URL) {
    await nodemailer.createTransport(SMTP_URL).sendMail({ from: MAIL_FROM, ...mail });
  } else if (MAIL_OUTBOX_DIR) {
    await mkdir(MAIL_OUTBOX_DIR, { recursive: true });
    const file = join(MAIL_OUTBOX_DIR, `${Date.now()}-${randomUUID()}.json`);
    await writeFile(file, JSON.stringify(mail, null, 2));
  } else {
    throw new Error('No mail server is set');
  }
}
