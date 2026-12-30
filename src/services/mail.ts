import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { config } from '../config.js';

export type Mail = { to: string; subject: string; text: string };

/** A mail service this server has a login for. The url holds the password: never log or answer it. */
export type MailService = { id: string; name: string; url: string };

/** A service that can't be reached must fail soon, so that the other gets its turn. */
const mailDeadlineMs = 30_000;
/** For so long the other service goes first, so that not every email waits for one that is away. */
const awayMs = 5 * 60_000;

const known = [
  { id: 'ses', name: 'Amazon SES', host: /\.amazonaws\.com$/ },
  { id: 'brevo', name: 'Brevo', host: /\.brevo\.com$/ },
];

export function serviceAt(url: string): MailService {
  const { hostname } = new URL(url);
  const found = known.find(({ host }) => host.test(hostname));
  return { id: found?.id ?? hostname, name: found?.name ?? hostname, url };
}

/** In the server's own order: SMTP_URL, then SMTP_BACKUP_URL. */
export function mailServices(): MailService[] {
  const { SMTP_URL, SMTP_BACKUP_URL, MAIL_OUTBOX_DIR } = config();
  const services = [SMTP_URL, SMTP_BACKUP_URL].filter((url) => url !== undefined).map(serviceAt);
  if (services.length === 0 && MAIL_OUTBOX_DIR) return [{ id: 'folder', name: 'Folder', url: '' }];
  return services;
}

export const canSendMail = () => mailServices().length > 0;

/** The chosen one first. A choice that this server no longer has a login for changes nothing. */
export const inOrder = (first: string | null, services = mailServices()) => [
  ...services.filter(({ id }) => id === first),
  ...services.filter(({ id }) => id !== first),
];

type Failure = { service: string; reason: string; refusedAddress: boolean };

/** No service took the email. The message is safe to log: it has no address, link or password. */
export class MailNotSent extends Error {
  /** Every service says that this address doesn't exist, so trying again won't help. */
  readonly hopeless: boolean;
  constructor(readonly failures: Failure[]) {
    super(`Mail service failed. ${failures.map((f) => `${f.service}: ${f.reason}`).join('. ')}`);
    this.hopeless = failures.length > 0 && failures.every((f) => f.refusedAddress);
  }
}

function describe({ name }: MailService, error: unknown): Failure {
  const { code, command, responseCode } = error as {
    code?: string;
    command?: string;
    responseCode?: number;
  };
  // The server's own words can hold the address, so only the codes are kept.
  return {
    service: name,
    reason: [code ?? 'failed', command, responseCode].filter(Boolean).join(' '),
    refusedAddress: command === 'RCPT TO' && responseCode !== undefined && responseCode >= 500,
  };
}

let onFailure: (failure: MailNotSent) => void = () => undefined;
/** Hears about a service that failed while the other sent the email, and when Kaj gives up on one. */
export const onMailFailure = (listener: typeof onFailure) => (onFailure = listener);
export const tellFailure = (failure: MailNotSent) => onFailure(failure);

const awayUntil = new Map<string, number>();
/** Only for tests. */
export const forgetAway = () => awayUntil.clear();

/** Tries each service once, and answers which one took the email. */
export async function sendMail(mail: Mail, services: MailService[]): Promise<MailService> {
  const isAway = ({ id }: MailService) => (awayUntil.get(id) ?? 0) > Date.now();
  const order = [...services.filter((one) => !isAway(one)), ...services.filter(isAway)];
  const failures: Failure[] = [];
  for (const service of order) {
    try {
      await sendBy(service, mail);
      awayUntil.delete(service.id);
      if (failures.length > 0) tellFailure(new MailNotSent(failures));
      return service;
    } catch (error) {
      const failure = describe(service, error);
      if (!failure.refusedAddress) awayUntil.set(service.id, Date.now() + awayMs);
      failures.push(failure);
    }
  }
  throw new MailNotSent(failures);
}

async function sendBy(service: MailService, mail: Mail) {
  const { MAIL_FROM, MAIL_OUTBOX_DIR } = config();
  if (!MAIL_OUTBOX_DIR) return sendBySmtp(service.url, { from: MAIL_FROM, ...mail });
  await mkdir(MAIL_OUTBOX_DIR, { recursive: true });
  const file = join(MAIL_OUTBOX_DIR, `${Date.now()}-${randomUUID()}.json`);
  await writeFile(file, JSON.stringify({ ...mail, by: service.id }, null, 2));
}

const connection = (url: string, deadlineMs: number) => {
  const step = Math.min(10_000, deadlineMs);
  return nodemailer.createTransport({
    url,
    connectionTimeout: step,
    greetingTimeout: step,
    socketTimeout: step,
  });
};

/** Exported for the tests, which use a shorter deadline. */
export async function sendBySmtp(
  url: string,
  mail: Mail & { from?: string },
  deadlineMs = mailDeadlineMs,
) {
  const transport = connection(url, deadlineMs);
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

/** Signs in to each service without sending anything. For the command "kaj mail check". */
export async function checkMail(services = mailServices()) {
  return Promise.all(
    services.map(async (service) => {
      const transport = connection(service.url, mailDeadlineMs);
      try {
        await transport.verify();
        return { name: service.name, problem: null };
      } catch (error) {
        return { name: service.name, problem: describe(service, error).reason };
      } finally {
        transport.close();
      }
    }),
  );
}
