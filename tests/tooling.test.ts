import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ESLint } from 'eslint';
import { describe, expect, inject, it } from 'vitest';
import { safeError } from '../src/http/log.js';
import { openApiDocument } from '../src/http/openapi.js';
import { routes } from '../src/http/routes.js';
import { fakeGithub } from './helpers/github.js';
import { nobody } from './helpers/world.js';

const run = promisify(execFile);
const tsx = (args: string[], env: Record<string, string> = {}) =>
  run('node_modules/.bin/tsx', args, {
    env: {
      ...process.env,
      DATABASE_ADMIN_URL: inject('db').owner,
      DATABASE_URL: inject('db').app,
      ...env,
    },
  }).then(
    ({ stdout }) => ({ ok: true, out: stdout }),
    (error: { stdout: string; stderr: string }) => ({
      ok: false,
      out: error.stdout + error.stderr,
    }),
  );

describe('the lint rule', () => {
  const problems = async (filePath: string, code: string) => {
    const [result] = await new ESLint().lintText(code, { filePath });
    return result!.messages.map((m) => m.ruleId);
  };
  it.each([
    `import pg from 'pg';\nexport default pg;\n`,
    `import { sql } from 'drizzle-orm';\nexport default sql;\n`,
    `import { database } from '../db/client.js';\nexport default database;\n`,
  ])('blocks the database outside services: %s', async (code) => {
    expect(await problems('src/http/app.ts', code)).toContain('no-restricted-imports');
    expect(await problems('src/services/auth.ts', code)).not.toContain('no-restricted-imports');
  });
});

describe('the settings for attached files', () => {
  const off = { S3_BUCKET: '', S3_REGION: '', S3_ACCESS_KEY_ID: '', S3_SECRET_ACCESS_KEY: '' };
  const check = (env: Record<string, string>) =>
    tsx(['src/cli.ts', 'files', 'check'], { ...off, ATTACHMENTS_DIR: '', ...env });

  it('are checked by a command, and may be left out', async () => {
    const [disk, none, half, both, front] = await Promise.all([
      check({ ATTACHMENTS_DIR: join(inject('mailDir'), '..', 'checked') }),
      check({}),
      check({ S3_BUCKET: 'kaj-files', S3_ACCESS_KEY_ID: 'AKIAEXAMPLE' }),
      check({
        S3_BUCKET: 'kaj-files',
        S3_REGION: 'eu-central-1',
        S3_ACCESS_KEY_ID: 'AKIAEXAMPLE',
        S3_SECRET_ACCESS_KEY: 'very-secret',
        ATTACHMENTS_DIR: '/somewhere',
      }),
      check({ ATTACHMENTS_CDN_URL: 'https://cdn.example.com' }),
    ]);
    expect(disk).toMatchObject({ ok: true, out: expect.stringContaining('Attachments work') });
    expect(none).toMatchObject({ ok: false, out: expect.stringContaining('attachments are off') });
    expect(half.out).toContain('S3_REGION, S3_SECRET_ACCESS_KEY must be set too');
    expect(both.out).toContain('both set');
    expect(front.out).toContain('ATTACHMENTS_CDN_KEY_ID, ATTACHMENTS_CDN_PRIVATE_KEY must be set');
    expect(front.out).toContain('needs S3_BUCKET');
    expect(both.out).not.toContain('very-secret');
  });
});

describe('the server', () => {
  it("won't start with the owner's database user", async () => {
    const result = await tsx(['src/server.ts'], {
      DATABASE_URL: inject('db').owner,
      LOG_LEVEL: 'info',
    });
    expect(result.ok).toBe(false);
    expect(result.out).toMatch(/will not start/);
  });
  it('refuses production without https, and never prints the secret', async () => {
    const result = await tsx(['src/server.ts'], { NODE_ENV: 'production', LOG_LEVEL: 'info' });
    expect(result.out).toMatch(/must use https/);
    expect(result.out).not.toContain(process.env.KAJ_SECRET);
  });
});

describe('kaj workspace', () => {
  it('creates, suspends and reopens a workspace', async () => {
    const slug = `cli-${randomBytes(5).toString('hex')}`;
    const email = `${slug}@example.com`;
    const create = [
      'src/cli.ts',
      'workspace',
      'create',
      '--slug',
      slug,
      '--name',
      'Cli',
      '--admin-email',
      email,
      '--admin-name',
      'Ana',
    ];
    const created = await tsx(create);
    const password = /shown once: (\S+)/.exec(created.out)![1]!;
    const signedIn = await nobody().post('/auth/login', { email, password });
    expect(signedIn.status).toBe(204);
    const person = nobody();
    Object.assign(person, {
      cookie: (signedIn.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0],
    });
    expect((await person.get(`/w/${slug}/`)).body.role).toBe('admin');

    expect((await tsx(['src/cli.ts', 'workspace', 'suspend', '--slug', slug])).ok).toBe(true);
    await person.get(`/w/${slug}/`).expect(404);
    expect((await tsx(['src/cli.ts', 'workspace', 'resume', '--slug', slug])).ok).toBe(true);
    await person.get(`/w/${slug}/`).expect(200);
    expect((await tsx(create)).out).toMatch(/already used/);
  });
});

describe("the tests' stand-ins for GitHub and OpenRouter", () => {
  const ports = [
    process.env.GITHUB_URL!,
    process.env.GITHUB_API_URL!,
    process.env.OPENROUTER_URL!,
  ].map((address) => Number(new URL(address).port));
  it('have ports that no system hands out by itself', () => {
    expect(new Set(ports).size).toBe(3);
    for (const port of ports) expect(port).toBeLessThan(32_768);
  });
  it('say at once when a port is taken', async () => {
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(ports[0], '127.0.0.1', resolve));
    await expect(fakeGithub()).rejects.toThrow(/EADDRINUSE/);
    await new Promise((resolve) => other.close(resolve));
  });
});

describe('openapi.json', () => {
  it('matches the routes. If not, run npm run openapi', async () => {
    const saved: unknown = JSON.parse(await readFile('openapi.json', 'utf8'));
    expect(saved).toEqual(JSON.parse(JSON.stringify(openApiDocument(routes))));
  });
});

describe('the lint rules', () => {
  const eslint = new ESLint();
  const problems = async (code: string, filePath: string) =>
    (await eslint.lintText(code, { filePath }))[0]!.messages.map((message) => message.message);
  const calls = [
    "import { askOpenRouter } from './ai/openrouter.js';\nvoid askOpenRouter;\n",
    "void fetch('https://openrouter.ai/api/v1/chat/completions');\n",
    "import { config } from '../config.js';\nvoid fetch(`${config().OPENROUTER_URL}/x`);\n",
  ];

  it('let only services/ai/ call OpenRouter', async () => {
    for (const code of calls) {
      expect(await problems(code, 'src/services/names.ts'), code).toContainEqual(
        expect.stringContaining('Only services/ai/ may call OpenRouter'),
      );
    }
    const route =
      "import { askOpenRouter } from '../services/ai/openrouter.js';\nvoid askOpenRouter;\n";
    expect(await problems(route, 'src/http/routes.ts')).toContainEqual(
      expect.stringContaining('Only services/ai/ may call OpenRouter'),
    );
    expect(await problems(calls[1]!, 'src/services/ai/openrouter.ts')).toEqual([]);
  });
});

describe('the error log', () => {
  it('leaves out messages, which can hold what people typed', () => {
    const cause = Object.assign(new Error('Key (email)=(priya@example.com) exists'), {
      code: '23505',
    });
    const error = new Error('Failed query: insert ... params: secret-token', { cause });
    const text = JSON.stringify(safeError(error));
    expect(text).toContain('23505');
    expect(text).not.toMatch(/priya|secret-token/);
  });
});
