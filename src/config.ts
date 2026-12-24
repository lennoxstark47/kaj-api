import { existsSync } from 'node:fs';
import { z } from 'zod';

const blankIsMissing = (value: unknown) => (value === '' ? undefined : value);
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(blankIsMissing, schema.optional());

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
    MAIL_FROM: optional(z.string()),
    /** Development and tests only: write emails to this folder instead of sending them. */
    MAIL_OUTBOX_DIR: optional(z.string()),
    /** How many proxies sit in front of the server. Needed to rate limit by the real address. */
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    LOG_LEVEL: z.string().default('info'),
  })
  .superRefine((env, ctx) => {
    const refuse = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (env.SMTP_URL && !env.MAIL_FROM) refuse('MAIL_FROM is needed when SMTP_URL is set');
    if (env.NODE_ENV === 'production') {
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
