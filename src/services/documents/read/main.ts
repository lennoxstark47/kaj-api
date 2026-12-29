import { readPdf } from './pdf.ts';
import { readPlain } from './plain.ts';
import { CantRead, type Problem, type Read } from './shape.ts';
import { readWord } from './word.ts';

/* Reads one file from its input, and writes what it found. Started by ../reading.ts, once for each file. */

const [kind, mostPages] = process.argv.slice(2);

async function read(bytes: Uint8Array): Promise<Read> {
  if (kind === 'pdf') return readPdf(bytes, Number(mostPages));
  const found = kind === 'word' ? readWord(bytes) : readPlain(bytes, kind === 'markdown');
  if (found.pages > Number(mostPages)) throw new CantRead('pages');
  return found;
}

const parts: Buffer[] = [];
for await (const part of process.stdin) parts.push(part as Buffer);
let answer: Read | { problem: Problem };
try {
  answer = await read(new Uint8Array(Buffer.concat(parts)));
} catch (error) {
  // What went wrong inside a file is of no use to anyone, and its message can hold text from it.
  answer = { problem: error instanceof CantRead ? error.problem : 'broken' };
}
process.stdout.write(JSON.stringify(answer));
