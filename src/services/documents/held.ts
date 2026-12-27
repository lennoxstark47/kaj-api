import { randomUUID } from 'node:crypto';
import type { Ctx } from '../context.js';
import { conflict } from '../errors.js';
import type { Document } from './reading.js';

/*
 * What was read from files, until the draft is ready. It is only in the memory of this process: never
 * in the database, whose copies and backups would keep it, and never in a job. If the server restarts,
 * it is gone, and the person chooses the files again.
 */

const hour = 60 * 60 * 1000;
/** Files that one person can have waiting, chosen and forgotten ones included. */
const mostOfOne = 30;
const mostLettersOfAll = 60_000_000;

type Held = {
  owner: string;
  document: Document;
  letters: number;
  timer: NodeJS.Timeout;
};
const held = new Map<string, Held>();

const ownerOf = (ctx: Ctx) => `${ctx.workspaceId} ${ctx.userId}`;

export function forget(id: string) {
  clearTimeout(held.get(id)?.timer);
  held.delete(id);
}

export function hold(ctx: Ctx, document: Document, time = hour): string {
  const owner = ownerOf(ctx);
  const letters = document.blocks.reduce(
    (sum, block) => sum + (block.kind === 'row' ? block.cells.join('').length : block.text.length),
    0,
  );
  const mine = [...held].filter(([, one]) => one.owner === owner);
  // The oldest go first. Someone who chose 30 files has forgotten about them.
  for (const [id] of mine.slice(0, Math.max(0, mine.length + 1 - mostOfOne))) forget(id);
  const all = [...held.values()].reduce((sum, one) => sum + one.letters, 0);
  if (all + letters > mostLettersOfAll) {
    throw conflict('busy', 'Kaj is reading many files right now. Try again in an hour.');
  }
  const id = randomUUID();
  const timer = setTimeout(() => forget(id), time);
  timer.unref();
  held.set(id, { owner, document, letters, timer });
  return id;
}

/** Only for whoever chose the file. */
export function heldBy(ctx: Ctx, id: string): Document | null {
  const one = held.get(id);
  return one?.owner === ownerOf(ctx) ? one.document : null;
}

export const countHeld = () => held.size;
