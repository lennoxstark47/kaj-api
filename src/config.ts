import { createPrivateKey } from 'node:crypto';
import { existsSync } from 'node:fs';
import { z } from 'zod';

const blankIsMissing = (value: unknown) => (value === '' ? undefined : value);
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(blankIsMissing, schema.optional());

/** A PEM file, or the same in base64, because a setting is one line. */
const privateKey = z.string().transform((text, ctx) => {
  const pem = text.includes('-----BEGIN') ? text : Buffer.from(text, 'base64').toString('utf8');
  try {
    return createPrivateKey(pem);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'is not a private key' });
    return z.NEVER;
  }
});
const address = z.url().transform((url) => url.replace(/\/+$/, ''));

/** All of these, or none. Without them GitHub is off, and Kaj never contacts it. */
const githubNames = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_PRIVATE_KEY',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'GITHUB_WEBHOOK_SECRET',
] as const;

/** All of these, or none. */
const s3Names = ['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;

/** All of these, or none. Without them, files go through Kaj's server. */
const cdnNames = [
  'ATTACHMENTS_CDN_URL',
  'ATTACHMENTS_CDN_KEY_ID',
  'ATTACHMENTS_CDN_PRIVATE_KEY',
] as const;

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    KAJ_MODE: z.enum(['hosted', 'self_hosted']).default('hosted'),
    /** Public address of the web app. Used in links, and to refuse requests from other sites. */
    KAJ_URL: z.url().transform((url) => url.replace(/\/+$/, '')),
    KAJ_SECRET: z.string().min(32, 'KAJ_SECRET must be at least 32 characters'),
    PORT: z.coerce.number().int().default(4000),
    DATABASE_URL: z.string().min(1),
    SMTP_URL: optional(z.string()),
    /** A second mail service, for when the first one can't send. Admins may put it first. */
    SMTP_BACKUP_URL: optional(z.string()),
    MAIL_FROM: optional(z.string()),
    /** Development and tests only: write emails to this folder instead of sending them. */
    MAIL_OUTBOX_DIR: optional(z.string()),
    /** How many proxies sit in front of the server. Needed to rate limit by the real address. */
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    LOG_LEVEL: z.string().default('info'),
    GITHUB_APP_ID: optional(z.string().regex(/^\d+$/, 'must be a number')),
    GITHUB_APP_SLUG: optional(
      z.string().regex(/^[a-z0-9-]+$/, 'has small letters and dashes only'),
    ),
    GITHUB_PRIVATE_KEY: optional(privateKey),
    GITHUB_CLIENT_ID: optional(z.string()),
    GITHUB_CLIENT_SECRET: optional(z.string()),
    GITHUB_WEBHOOK_SECRET: optional(z.string().min(20, 'must be at least 20 characters')),
    /** Only for GitHub Enterprise Server. */
    GITHUB_URL: z.preprocess(blankIsMissing, address.default('https://github.com')),
    GITHUB_API_URL: z.preprocess(blankIsMissing, address.default('https://api.github.com')),
    /** Only for tests. The key belongs to a workspace, so it is in the database, not here. */
    OPENROUTER_URL: z.preprocess(blankIsMissing, address.default('https://openrouter.ai')),
    /** Where attached files are: a private bucket, or a folder on this server. Off without either. */
    S3_BUCKET: optional(
      z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'has small letters, numbers and dashes only'),
    ),
    S3_REGION: optional(z.string().regex(/^[a-z0-9-]+$/, 'looks like eu-central-1')),
    S3_ACCESS_KEY_ID: optional(z.string().trim()),
    S3_SECRET_ACCESS_KEY: optional(z.string().trim()),
    /** Only for a server that isn't Amazon's, such as MinIO. */
    S3_ENDPOINT: optional(address),
    ATTACHMENTS_DIR: optional(z.string()),
    /** A CloudFront distribution in front of the bucket, and the key that signs its addresses. */
    ATTACHMENTS_CDN_URL: optional(address),
    ATTACHMENTS_CDN_KEY_ID: optional(z.string().trim()),
    ATTACHMENTS_CDN_PRIVATE_KEY: optional(privateKey),
    ATTACHMENTS_MAX_MB: z.preprocess(
      blankIsMissing,
      z.coerce.number().int().min(1).max(500).default(50),
    ),
  })
  .superRefine((env, ctx) => {
    const refuse = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (env.SMTP_URL && !env.MAIL_FROM) refuse('MAIL_FROM is needed when SMTP_URL is set');
    if (env.SMTP_BACKUP_URL && !env.SMTP_URL)
      refuse('SMTP_URL is needed when SMTP_BACKUP_URL is set');
    for (const name of ['SMTP_URL', 'SMTP_BACKUP_URL'] as const) {
      const url = env[name];
      if (url && !(/^smtps?:\/\/./.test(url) && URL.canParse(url))) {
        refuse(`${name} must be an address such as smtp://USER:PASSWORD@smtp.example.com:587`);
      }
    }
    const missing = githubNames.filter((name) => env[name] === undefined);
    if (missing.length > 0 && missing.length < githubNames.length) {
      refuse(`${missing.join(', ')} must be set too, or none of the GitHub settings`);
    }
    const missingS3 = s3Names.filter((name) => env[name] === undefined);
    if (missingS3.length > 0 && missingS3.length < s3Names.length) {
      refuse(`${missingS3.join(', ')} must be set too, or none of the S3 settings`);
    }
    const missingCdn = cdnNames.filter((name) => env[name] === undefined);
    if (missingCdn.length > 0 && missingCdn.length < cdnNames.length) {
      refuse(`${missingCdn.join(', ')} must be set too, or none of the ATTACHMENTS_CDN settings`);
    }
    if (env.ATTACHMENTS_CDN_URL && !env.S3_BUCKET) {
      refuse('ATTACHMENTS_CDN_URL needs S3_BUCKET, because CloudFront reads from there');
    }
    if (env.S3_BUCKET && env.ATTACHMENTS_DIR) {
      refuse('S3_BUCKET and ATTACHMENTS_DIR are both set. Files can only be kept in one place');
    }
    if (env.NODE_ENV === 'production') {
      if (![env.GITHUB_URL, env.GITHUB_API_URL].every((url) => url.startsWith('https://'))) {
        refuse('GITHUB_URL and GITHUB_API_URL must use https in production');
      }
      if (!env.OPENROUTER_URL.startsWith('https://')) {
        refuse('OPENROUTER_URL must use https in production');
      }
      if (env.ATTACHMENTS_CDN_URL && !env.ATTACHMENTS_CDN_URL.startsWith('https://')) {
        refuse('ATTACHMENTS_CDN_URL must use https in production');
      }
      if (!env.KAJ_URL.startsWith('https://')) refuse('KAJ_URL must use https in production');
      if (env.MAIL_OUTBOX_DIR) refuse('MAIL_OUTBOX_DIR cannot be used in production');
    }
  });

export type Config = z.infer<typeof schema>;

export function loadEnvFile() {
  if (existsSync('.env')) process.loadEnvFile('.env');
}

let cached: Config | undefined;

export function config(): Config {
  if (cached) return cached;
  const result = schema.safeParse(process.env);
  if (!result.success) {
    // Name the settings, never print their values.
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')} ${i.message}`.trimEnd());
    throw new Error(`Kaj can't start. Check these settings:\n${problems.join('\n')}`);
  }
  return (cached = result.data);
}
