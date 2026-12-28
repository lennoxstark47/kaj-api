/*
 * What is read from a file. This folder runs in a process of its own, which knows nothing else of Kaj:
 * see ../reading.ts. Its files name each other with .ts, so that Node can also run them unbuilt.
 */

export type Kind = 'pdf' | 'word' | 'markdown' | 'text';

export type Block =
  | { kind: 'heading'; level: number; text: string; page: number | null }
  /** Of a list. done is there when it has a box to tick. */
  | { kind: 'item'; depth: number; text: string; page: number | null; done?: boolean }
  /** Of a table. first begins a new one. */
  | { kind: 'row'; cells: string[]; first: boolean; page: number | null }
  | { kind: 'text'; text: string; page: number | null };

export type Read = {
  pages: number;
  /** Whether the file says where its pages begin. Otherwise they are counted by their length. */
  paged: boolean;
  /** Pages of a PDF without a single letter, such as scans and pictures. */
  empty: number[];
  blocks: Block[];
};

/** Why a file can't be read. The words for people are in ../reading.ts. */
export type Problem = 'password' | 'broken' | 'scan' | 'empty' | 'pages' | 'huge';

export class CantRead extends Error {
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(problem);
    this.problem = problem;
  }
}

/** About a page of plain text, for files that don't say where theirs begin. */
export const lettersOnPage = 3000;
/** Far more than 100 pages hold. */
export const mostLetters = 1_000_000;

export const tidy = (text: string) =>
  text
    .normalize('NFC')
    // Characters that show nothing, or that a font keeps for its bullets. Joiners stay: Bangla needs them.
    .replace(/[\u00ad\u200b\ufeff\p{Cc}]/gu, (one) => (/\s/.test(one) ? ' ' : ''))
    .replace(/\s+/g, ' ')
    .trim();

/** A sign or a number that begins an item of a list, and what follows it. */
const mark =
  /^(?:([•‣▪■◦○●∙·➢➤✓✔❖\uf000-\uf0ff]|[-–—*+o](?=\s))\s*|(\(?(?:\d{1,3}|[a-z]|[ivx]{1,4})[.)])\s+)(?=\S)/u;
/** A sign that stands alone, because its file wrote the words after it by themselves. */
export const isSign = (text: string) => /^(?:[•‣▪■◦○●∙·➢➤✓✔❖\uf000-\uf0ff]|[-–—*+o])$/u.test(text);
/** The same with a number: "4." or "b)". */
export const isNumber = (text: string) => /^\(?(?:\d{1,3}|[a-z]|[ivx]{1,4})[.)]$/u.test(text);
/** "SCOPE OF WORK" is a heading, whatever its size. A short word can be a name, such as "WHO". */
export const isShouted = (text: string) =>
  text.length <= 90 &&
  !/[.!?;,]$/.test(text) &&
  /\p{Lu}{4}/u.test(text) &&
  !/\p{Ll}/u.test(text) &&
  (text.match(/\p{Lu}/gu)?.length ?? 0) >= 6;
/** "IV.", "4.2" or "A.", when it stands alone before a heading. Letters are below numbers. */
export function chapterLevel(text: string) {
  if (/^(?:\p{L}+ )?[IVX]{1,5}[.):]?$/u.test(text)) return 1;
  const parts = /^(?:\p{L}+ )?(\d{1,2}(?:\.\d{1,2})*)[.):]?$/u.exec(text)?.[1];
  if (parts) return parts.split('.').length;
  return /^\(?[A-Z][.):]$/.test(text) ? 2 : null;
}
export function readMark(text: string) {
  const found = mark.exec(text);
  return found && { rest: text.slice(found[0].length), number: found[2] ?? null };
}

export function countPages(blocks: Block[]) {
  let letters = 0;
  for (const block of blocks) {
    letters += block.kind === 'row' ? block.cells.join(' ').length : block.text.length;
  }
  if (letters > mostLetters) throw new CantRead('huge');
  return Math.max(1, Math.ceil(letters / lettersOnPage));
}
