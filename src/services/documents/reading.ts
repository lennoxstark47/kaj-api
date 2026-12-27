import { execFile, spawn, type SpawnOptionsWithStdioTuple } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AppError, invalid } from '../errors.js';
import type { Kind, Problem, Read } from './read/shape.ts';

/*
 * A file from outside can be made to harm whoever reads it. So each is read by a process of its own,
 * which can't write files, start programs or see Kaj's settings, and is ended when it takes too much
 * memory or time. The file only passes through memory. Nothing of it is written down, also not when
 * something goes wrong.
 */

export const mostFiles = 10;
export const mostBytes = 10_000_000;
export const mostPages = 100;

const atOnce = 2;
const mostWaiting = 20;
const seconds = 20;
const mostMemory = 700_000_000;
const mostAnswer = 12_000_000;

const page = z.int().min(1).nullable();
const text = z.string();
/** Checked again here, because the process that read the file isn't trusted. */
const answer = z.union([
  z.object({
    problem: z.enum(['password', 'broken', 'scan', 'empty', 'pages', 'huge'] satisfies Problem[]),
  }),
  z.object({
    pages: z.int().min(1),
    paged: z.boolean(),
    empty: z.array(z.int()),
    blocks: z.array(
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('heading'), level: z.int(), text, page }),
        z.object({
          kind: z.literal('item'),
          depth: z.int(),
          text,
          page,
          done: z.boolean().optional(),
        }),
        z.object({ kind: z.literal('row'), cells: z.array(text), first: z.boolean(), page }),
        z.object({ kind: z.literal('text'), text, page }),
      ]),
    ),
  }),
]);

const names: Record<Kind, string> = {
  pdf: 'a PDF',
  word: 'a Word file',
  markdown: 'a Markdown file',
  text: 'a text file',
};
const endings: Record<string, Kind> = {
  pdf: 'pdf',
  docx: 'word',
  md: 'markdown',
  markdown: 'markdown',
  txt: 'text',
};

const starts = (bytes: Uint8Array, sign: string, within = 0) =>
  Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    Math.min(bytes.length, within + sign.length),
  ).includes(sign, 0, 'latin1');
/** What Office wrote before 2007, and what it still puts around a file with a password. */
const oldOffice = 'ÐÏ\u0011à¡±\u001aá';

const refuse = (message: string) => invalid({ file: message });

/** By its name, if what is inside fits. A name is only a promise. */
function kindOf(name: string, bytes: Uint8Array): Kind {
  const ending = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  const inside: Kind | 'old' | null = starts(bytes, '%PDF-', 1024)
    ? 'pdf'
    : starts(bytes, 'PK\u0003\u0004')
      ? 'word'
      : starts(bytes, oldOffice)
        ? 'old'
        : null;
  if (inside === 'old' && (ending === 'docx' || ending === 'doc')) {
    const locked = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).includes(
      Buffer.from('EncryptedPackage', 'utf16le'),
    );
    throw refuse(
      locked
        ? problems.password(name)
        : `${name} is in Word’s old format. Open it and save it as .docx, then choose that.`,
    );
  }
  const kind = endings[ending];
  if (!kind) throw refuse(`${name} isn’t a PDF, Word, Markdown or text file.`);
  const fits = kind === 'pdf' || kind === 'word' ? inside === kind : inside === null;
  if (!fits) {
    throw refuse(
      `${name} isn’t ${names[kind]}, whatever its name says. Open it, save it again, then choose that.`,
    );
  }
  return kind;
}

const problems: Record<Problem | 'heavy', (name: string) => string> = {
  password: (name) => `${name} needs a password. Save a copy without one, then choose that.`,
  broken: (name) => `Kaj can’t read ${name}. It may be damaged. Open it and save it again.`,
  scan: (name) =>
    `${name} is a scan or a picture, so Kaj finds no text in it. Use one with text that you can select.`,
  empty: (name) => `There is no text in ${name}.`,
  pages: (name) => `${name} is too long. Kaj reads ${mostPages} pages at most.`,
  huge: (name) => `${name} holds too much. Leave out pictures and attachments, then save it again.`,
  heavy: (name) => `${name} takes too long to read. Leave out large pictures, then save it again.`,
};

/** Bytes of memory that a process uses, or null when it has ended. */
async function memoryOf(pid: number): Promise<number | null> {
  if (process.platform === 'linux') {
    const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
    const found = /^VmRSS:\s+(\d+) kB/m.exec(status);
    return found && Number(found[1]) * 1024;
  }
  return new Promise((done) => {
    execFile('ps', ['-o', 'rss=', '-p', String(pid)], (error, out) => {
      done(error ? null : Number(out.trim()) * 1024);
    });
  });
}

/** Works both from src/, where tests and development run, and from dist/. */
const here = fileURLToPath(new URL('./read/', import.meta.url));
const main = `${here}main${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`;
const root = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * What the process gets: Kaj's own code to read, and nothing else. Never .env, which is beside it, and
 * no settings, so no secrets. What it complains about could hold text of the file, so nobody hears it.
 * Exported for the test that tries to do more.
 */
export const apart = {
  args: [
    '--permission',
    `--allow-fs-read=${root}src/services/documents/read/`,
    `--allow-fs-read=${root}dist/`,
    `--allow-fs-read=${root}node_modules/`,
    `--allow-fs-read=${root}package.json`,
    '--max-old-space-size=300',
  ],
  options: { env: {}, stdio: ['pipe', 'pipe', 'ignore'] },
} satisfies { args: string[]; options: SpawnOptionsWithStdioTuple<'pipe', 'pipe', 'ignore'> };

type Limits = { seconds: number; memory: number };

/** Runs the reading process on one file. Exported for tests, which give it less time and memory. */
export async function readApart(
  kind: Kind,
  bytes: Uint8Array,
  limits: Limits = { seconds, memory: mostMemory },
): Promise<Read | { problem: Problem | 'heavy' }> {
  const child = spawn(
    process.execPath,
    [...apart.args, main, kind, String(mostPages)],
    apart.options as SpawnOptionsWithStdioTuple<'pipe', 'pipe', 'ignore'>,
  );
  let heavy = false;
  const stop = () => {
    heavy = true;
    child.kill('SIGKILL');
  };
  const timer = setTimeout(stop, limits.seconds * 1000);
  const watch = setInterval(() => {
    if (child.pid === undefined) return;
    void memoryOf(child.pid).then((used) => {
      if (used !== null && used > limits.memory) stop();
    });
  }, 100);
  try {
    const out: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (part: Buffer) => {
      size += part.length;
      if (size > mostAnswer) stop();
      else out.push(part);
    });
    // It may end before it has read everything.
    child.stdin.on('error', () => undefined);
    child.stdin.end(bytes);
    const code = await new Promise<number | null>((done, fail) => {
      child.once('error', fail);
      child.once('close', done);
    });
    if (heavy) return { problem: 'heavy' };
    // Node ends it by itself when its own part of the memory is full.
    if (code !== 0) return { problem: code === null || code > 128 ? 'heavy' : 'broken' };
    const said = answer.safeParse(JSON.parse(Buffer.concat(out).toString('utf8')));
    return said.success ? said.data : { problem: 'broken' };
  } catch (error) {
    if (error instanceof SyntaxError) return { problem: 'broken' };
    throw error;
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
  }
}

let running = 0;
const queue: (() => void)[] = [];
/** Two at a time, so that reading files never takes the server away from everyone else. */
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= atOnce) {
    if (queue.length >= mostWaiting) {
      throw new AppError(
        503,
        'busy',
        'Kaj is reading many files right now. Try again in a minute.',
      );
    }
    await new Promise<void>((go) => queue.push(go));
  } else running += 1;
  try {
    return await work();
  } finally {
    const next = queue.shift();
    // Whoever is next takes this place.
    if (next) next();
    else running -= 1;
  }
}

export type Document = Read & { name: string; kind: Kind; bytes: number };

/** Reads a file, or says what is wrong with it in words that help. */
export async function readDocument(name: string, bytes: Uint8Array): Promise<Document> {
  if (bytes.length === 0) throw refuse(`${name} is empty.`);
  if (bytes.length > mostBytes) throw refuse(`${name} is larger than 10 MB.`);
  const kind = kindOf(name, bytes);
  const read = await inTurn(() => readApart(kind, bytes));
  if ('problem' in read) throw refuse(problems[read.problem](name));
  return { ...read, name, kind, bytes: bytes.length };
}
