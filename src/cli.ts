#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadEnvFile } from './config.js';
import { runMigrations } from './db/migrate.js';
import { fileCdn } from './services/files/cdn.js';
import { fileStorage, tryStorage } from './services/files/storage.js';
import { checkMail } from './services/mail.js';
import { newToken } from './services/secrets.js';
import { createWorkspace, setWorkspaceSuspended } from './services/workspace-admin.js';

const usage = `Usage:
  kaj migrate
  kaj workspace create --slug shebok --name "Shebok Health" --admin-email a@example.com --admin-name "Priya Sen" [--time-zone Asia/Dhaka]
  kaj workspace suspend --slug shebok
  kaj workspace resume --slug shebok
  kaj files check
  kaj mail check

workspace create reads the admin's password from KAJ_ADMIN_PASSWORD, or makes one and shows it once.`;

function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} first.`);
  return value;
}

async function main() {
  loadEnvFile();
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      slug: { type: 'string' },
      name: { type: 'string' },
      'admin-email': { type: 'string' },
      'admin-name': { type: 'string' },
      'time-zone': { type: 'string' },
    },
  });
  const need = (name: keyof typeof values) => {
    const value = values[name]?.trim();
    if (!value) throw new Error(`--${name} is missing.\n\n${usage}`);
    return value;
  };

  switch (positionals.join(' ')) {
    case 'migrate':
      await runMigrations(setting('DATABASE_ADMIN_URL'), setting('DATABASE_URL'));
      console.log('The database is up to date.');
      return;
    case 'workspace create': {
      const chosen = process.env.KAJ_ADMIN_PASSWORD;
      if (chosen && chosen.length < 10) {
        throw new Error('KAJ_ADMIN_PASSWORD needs at least 10 characters.');
      }
      const password = chosen ?? newToken().slice(0, 20);
      const slug = need('slug');
      if (!/^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/.test(slug)) {
        throw new Error('--slug can only have small letters, numbers and dashes.');
      }
      const email = need('admin-email');
      const result = await createWorkspace(setting('DATABASE_ADMIN_URL'), {
        slug,
        name: need('name'),
        timeZone: values['time-zone'],
        admin: { email, name: need('admin-name'), password },
      });
      console.log(`Created ${slug}. ${email} is its admin.`);
      if (!result.newPerson) console.log('They already had an account and keep their password.');
      else if (!chosen) console.log(`Password, shown once: ${password}`);
      return;
    }
    case 'workspace suspend':
    case 'workspace resume': {
      const suspended = positionals[1] === 'suspend';
      const slug = need('slug');
      if (!(await setWorkspaceSuspended(setting('DATABASE_ADMIN_URL'), slug, suspended))) {
        throw new Error(`There is no workspace called ${slug}.`);
      }
      console.log(suspended ? `Suspended ${slug}. Its data is kept.` : `${slug} is open again.`);
      return;
    }
    case 'files check': {
      const storage = fileStorage();
      if (!storage)
        throw new Error('S3_BUCKET and ATTACHMENTS_DIR are not set: attachments are off.');
      const cdn = fileCdn();
      await tryStorage(storage, cdn);
      console.log('Kaj can write, read and delete files. Attachments work.');
      if (cdn) console.log('CloudFront opens them with a signature, and refuses them without.');
      return;
    }
    case 'mail check': {
      const checked = await checkMail();
      if (checked.length === 0) throw new Error('SMTP_URL is not set: Kaj sends no email.');
      for (const { name, problem } of checked) {
        console.log(problem ? `${name}: does not work (${problem})` : `${name}: works`);
      }
      if (checked.some(({ problem }) => problem)) process.exitCode = 1;
      return;
    }
    default:
      console.log(usage);
      process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const { constraint } = error as { constraint?: string };
  if (constraint === 'workspaces_slug_unique') console.error('That slug is already used.');
  else console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
