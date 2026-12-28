import { getDocumentProxy } from 'unpdf';
import {
  CantRead,
  chapterLevel,
  isNumber,
  isShouted,
  isSign,
  mostLetters,
  readMark,
  tidy,
  type Block,
  type Read,
} from './shape.ts';

/*
 * A PDF says where letters stand, not what they are. Lines, paragraphs, lists, headings and tables are
 * worked out from their places and sizes.
 */

type Piece = { text: string; x: number; y: number; right: number; size: number };
/** Letters that stand together: a line of a paragraph, or of one cell. */
type Line = Piece & { page: number };
/** The lines of a page, and how high it is. */
type Page = { lines: Line[]; bottom: number; top: number };

/** The value that most letters have. */
function usual(lines: Line[], of: (line: Line) => number) {
  const counts = new Map<number, number>();
  for (const line of lines) {
    const value = Math.round(of(line) * 2) / 2;
    counts.set(value, (counts.get(value) ?? 0) + line.text.length);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
}

/** Where text begins that isn't indented: the leftmost place where a good part of it does. */
function leftOf(lines: Line[]) {
  const letters = new Map<number, number>();
  let sum = 0;
  for (const { x, text } of lines) {
    letters.set(Math.round(x), (letters.get(Math.round(x)) ?? 0) + text.length);
    sum += text.length;
  }
  const places = [...letters].sort((a, b) => a[0] - b[0]);
  return places.find(([, count]) => count >= sum * 0.1)?.[0] ?? places[0]?.[0] ?? 0;
}

type Item = { str: string; transform: number[]; width: number };

/** Pieces beside each other become a line. A wide gap begins another cell. */
function toLines(items: Item[], page: number): Line[] {
  const lines: Line[] = [];
  let now: Line | null = null;
  for (const { str, transform, width } of items) {
    const [a, b, , d, x, y] = transform as [number, number, number, number, number, number];
    // Text that stands on its side is a stamp or a label of a drawing.
    if (Math.abs(b) > Math.abs(a) || str === '') continue;
    const size = Math.abs(d) || Math.abs(a);
    if (str.trim() === '') continue;
    const gap: number = now ? x - now.right : 0;
    // The sign of a list stands far from its words, and is no cell of a table.
    const far = now && isSign(tidy(now.text)) ? 5 : 0.9;
    // Small letters above or below the line, such as 1st, belong to it.
    if (now && Math.abs(y - now.y) < now.size * 0.6 && gap > -now.size && gap < now.size * far) {
      now.text += (gap > now.size * 0.12 && !/\s$/.test(now.text) ? ' ' : '') + str;
      now.right = Math.max(now.right, x + width);
      if (str.trim().length > 2) now.size = Math.max(now.size, size);
    } else {
      now = { text: str, x, y, right: x + width, size, page };
      lines.push(now);
    }
  }
  return withoutStretching(lines)
    .map((line) => ({ ...line, text: tidy(line.text) }))
    .filter((line) => line.text);
}

/**
 * Text that fills its lines to both sides has wide gaps between its words, but all are the same. The
 * gaps between the cells of a table differ, because their words do.
 */
function withoutStretching(lines: Line[]): Line[] {
  const made: Line[] = [];
  for (let from = 0; from < lines.length;) {
    const first = lines[from]!;
    const gaps: number[] = [];
    let to = from + 1;
    for (; to < lines.length; to += 1) {
      const [before, line] = [lines[to - 1]!, lines[to]!];
      const gap = line.x - before.right;
      const { size } = first;
      if (Math.abs(line.y - first.y) > size * 0.2 || Math.abs(line.size - size) > 0.6) break;
      if (gap < 0 || gap > size * 3) break;
      if (Math.max(gap, ...gaps) - Math.min(gap, ...gaps) > size * 0.35) break;
      gaps.push(gap);
    }
    if (gaps.length < 3) to = from + 1;
    const all = lines.slice(from, to);
    made.push({ ...first, text: all.map(({ text }) => text).join(' '), right: all.at(-1)!.right });
    from = to;
  }
  return made;
}

/** What stands in the same place at the top or bottom of most pages, such as "Page 3 of 14". */
function withoutMargins(pages: Page[]) {
  const alike = (line: Line) =>
    `${line.text.replace(/\p{Nd}+/gu, '#').toLowerCase()} ${Math.round(line.y / 4)}`;
  const outside = ({ bottom, top }: Page, { y }: Line) =>
    y > top - (top - bottom) * 0.11 || y < bottom + (top - bottom) * 0.11;
  const seen = new Map<string, number>();
  for (const page of pages) {
    const found = page.lines.filter((line) => outside(page, line)).map(alike);
    for (const key of new Set(found)) seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const often = Math.max(2, Math.ceil(pages.filter(({ lines }) => lines.length > 0).length * 0.5));
  const number = /^(?:page|p\.)?\s*\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?$/i;
  return pages.map((page) =>
    page.lines.filter(
      (line) =>
        !outside(page, line) || ((seen.get(alike(line)) ?? 0) < often && !number.test(line.text)),
    ),
  );
}

type Cell = { lines: Line[] };
/** A paragraph, or several cells beside each other. */
type Group = { cells: Cell[] };

const topOf = ({ lines }: Cell) => Math.max(...lines.map((line) => line.y));
const bottomOf = ({ lines }: Cell) => Math.min(...lines.map((line) => line.y));

/**
 * Lines that follow each other become paragraphs. When the next one stands to the right, at the height
 * of what came before, it is another cell of a row: files write one cell after the other.
 */
function toGroups(lines: Line[], pitchOf: (line: Line) => number, edge: number): Group[] {
  const groups: Group[] = [];
  let before: Line | null = null;
  for (const line of lines) {
    const group = groups.at(-1);
    const cell = group?.cells.at(-1);
    if (!group || !cell || !before || before.page !== line.page) {
      groups.push({ cells: [{ lines: [line] }] });
    } else {
      const tops = Math.max(...group.cells.map(topOf));
      const bottoms = Math.min(...group.cells.map(bottomOf));
      const beside =
        line.x > Math.max(...cell.lines.map((one) => one.x)) + line.size &&
        line.x >= before.right - line.size * 0.5 &&
        line.y <= tops + line.size * 2.5 &&
        line.y >= bottoms - line.size * 0.6;
      const down = before.y - line.y;
      const pitch = pitchOf(before);
      // A cell can be written before the one beside it that has more lines.
      const goesOn =
        down > 0 &&
        down < line.size * pitch * 1.25 &&
        Math.abs(line.size - before.size) < line.size * 0.08 &&
        !startsAnother(cell, before, line, group.cells.length > 1 ? Infinity : edge);
      if (beside) {
        // Only now is it clear that what stands above belongs to the same cell.
        while (line.y > topOf(cell) + line.size * 0.6) {
          const above = groups.at(-2)?.cells;
          const last = above?.length === 1 ? above[0]!.lines.at(-1)! : undefined;
          const gap = last ? last.y - topOf(cell) : 0;
          if (!last || gap <= 0 || gap > line.size * pitch * 1.25) break;
          if (Math.abs(last.x - cell.lines[0]!.x) > line.size) break;
          cell.lines.unshift(...above![0]!.lines);
          groups.splice(-2, 1);
        }
        group.cells.push({ lines: [line] });
      } else if (goesOn) cell.lines.push(line);
      else groups.push({ cells: [{ lines: [line] }] });
    }
    before = line;
  }
  return groups;
}

/** Whether a line right under another begins something new, such as the next item of a list. */
function startsAnother(cell: Cell, before: Line, line: Line, edge: number) {
  if (readMark(line.text)) {
    // "The visit lasts 15 minutes or\n30. minutes" is rare, and an item that goes on isn't.
    return true;
  }
  const first = cell.lines[0]!;
  // In a cell of a table, lines are often centred.
  const middle = (one: Line) => (one.x + one.right) / 2;
  if (edge === Infinity && Math.abs(middle(line) - middle(first)) < line.size * 0.6) return false;
  // It stands further left than an item goes on, or further right than a paragraph does.
  if (line.x < first.x - line.size * 0.8) return true;
  if (cell.lines.length > 1 && Math.abs(line.x - before.x) > line.size * 0.8) return true;
  if (cell.lines.length === 1 && !readMark(first.text) && line.x > first.x + line.size * 0.8) {
    return true;
  }
  // Its first word would still have fitted, so somebody ended the line above on purpose.
  const word = line.text.split(' ', 1)[0]!;
  const wide = ((line.right - line.x) / line.text.length) * (word.length + 1);
  return edge !== Infinity && before.right + wide * 1.15 < edge;
}

/** Words that were cut at the end of a line are put together again. */
function join(lines: Line[]) {
  let text = '';
  for (const line of lines) {
    const cut = /\p{Ll}[-\u2010]$/u.test(text) && /^\p{Ll}/u.test(line.text);
    // "on-line" and "well-known" can't be told apart here, so the sign stays and no space is added.
    text += (text === '' || cut ? '' : ' ') + line.text;
  }
  return tidy(text);
}

export async function readPdf(bytes: Uint8Array, mostPages: number): Promise<Read> {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    pdf = await getDocumentProxy(bytes, {
      verbosity: 0,
      disableFontFace: true,
      useSystemFonts: false,
      stopAtErrors: false,
      maxImageSize: 1_000_000,
    });
  } catch (error) {
    throw new CantRead((error as Error).name === 'PasswordException' ? 'password' : 'broken');
  }
  if (pdf.numPages > mostPages) throw new CantRead('pages');

  const read: Page[] = [];
  const empty: number[] = [];
  let letters = 0;
  for (let number = 1; number <= pdf.numPages; number += 1) {
    const page = await pdf.getPage(number);
    const { items } = await page.getTextContent();
    const lines = toLines(
      items.filter((item) => 'str' in item),
      number,
    );
    page.cleanup();
    letters += lines.reduce((sum, line) => sum + line.text.length, 0);
    if (letters > mostLetters) throw new CantRead('huge');
    const [, bottom = 0, , top = 842] = page.view;
    read.push({ lines, bottom, top });
    if (!lines.some((line) => /[\p{L}\p{N}]/u.test(line.text))) empty.push(number);
  }
  if (empty.length === pdf.numPages) throw new CantRead('scan');

  const pages = withoutMargins(read);
  // A scan with only a stamp or a page number on each page.
  const left = pages.flat().reduce((sum, line) => sum + line.text.length, 0);
  if (left < 20 * pdf.numPages && empty.length > 0) throw new CantRead('scan');
  return { pages: pdf.numPages, paged: true, empty, blocks: toBlocks(pages) };
}

/** Made of places alone, so that tests can also give it pages by hand. */
export function toBlocks(pages: Line[][]): Block[] {
  const all = pages.flat();
  const size = usual(all, (line) => line.size);
  const body = all.filter((line) => Math.abs(line.size - size) < 0.6);
  const margin = leftOf(body);
  const rights = body.map((line) => line.right).sort((a, b) => a - b);
  const edge = rights[Math.floor(rights.length * 0.95)] ?? Infinity;

  // The usual step from one line to the next. The smaller ones are inside paragraphs. Text often has
  // more room between its lines than a table, and only text has lines from side to side.
  const isWide = (line: Line) => line.right - line.x > (edge - margin) * 0.6;
  const stepAfter = (wanted: (line: Line) => boolean) => {
    const steps = body.flatMap((line, index) => {
      const before = body[index - 1];
      const down = before && wanted(before) ? before.y - line.y : 0;
      return down > size * 0.9 && down < size * 2.2 ? [down / size] : [];
    });
    return steps.length < 5 ? null : steps.sort((a, b) => a - b)[Math.floor(steps.length * 0.3)]!;
  };
  const any = stepAfter(() => true) ?? 1.3;
  const [wide, narrow] = [stepAfter(isWide) ?? any, stepAfter((line) => !isWide(line)) ?? any];
  const pitchOf = (line: Line) => (isWide(line) ? wide : narrow);

  const groups = pages.flatMap((lines) => toGroups(lines, pitchOf, edge));
  const sizes = [
    ...new Set(
      groups.flatMap(({ cells }) =>
        cells.length === 1 && cells[0]!.lines[0]!.size > size * 1.08
          ? [Math.round(cells[0]!.lines[0]!.size)]
          : [],
      ),
    ),
  ].sort((a, b) => b - a);

  const blocks: Block[] = [];
  let columns = 0;
  for (const [index, { cells }] of groups.entries()) {
    const first = cells[0]!.lines[0]!;
    const { page } = first;
    // Columns of a page, not of a table.
    const isRow = cells.length > 1 && cells.every((cell) => cell.lines.length <= 12);
    // "IV." and, at some distance, "SCOPE OF WORK".
    const chapterOf = cells.length === 2 ? chapterLevel(join(cells[0]!.lines)) : null;
    if (chapterOf !== null && isShouted(join(cells[1]!.lines))) {
      const text = cells.map((cell) => join(cell.lines)).join(' ');
      blocks.push({ kind: 'heading', level: sizes.length + chapterOf, text, page });
      columns = 0;
      continue;
    }
    // A numbered list, with the numbers apart. In a table there would be more beside it.
    if (cells.length === 2 && isNumber(join(cells[0]!.lines))) {
      const depth = Math.max(0, Math.round((first.x - margin) / (size * 1.6)) - 1);
      blocks.push({ kind: 'item', depth, text: join(cells[1]!.lines), page });
      columns = 0;
      continue;
    }
    if (isRow) {
      blocks.push({
        kind: 'row',
        cells: cells.map((cell) => join(cell.lines)),
        first: columns !== cells.length,
        page,
      });
      columns = cells.length;
      continue;
    }
    columns = 0;
    for (const { lines } of cells) {
      const text = join(lines);
      const found = readMark(text);
      const begin = lines[0]!;
      const short = text.length <= 120 && !/[.!?;,।]$/.test(text);
      if (short && begin.size > size * 1.08) {
        blocks.push({
          kind: 'heading',
          level: sizes.indexOf(Math.round(begin.size)) + 1,
          text,
          page,
        });
        continue;
      }
      if (isShouted(text)) {
        const number = chapterLevel(text.split(' ', 1)[0]!);
        blocks.push({ kind: 'heading', level: sizes.length + (number ?? 1), text, page });
        continue;
      }
      // "4.2 Reminders" is a heading, and so is "4. Reminders" when no 5. follows it.
      const chapter = /^(\d{1,2}(?:\.\d{1,2})+)\.?\s+\p{L}/u.exec(text);
      const next = groups[index + 1]?.cells[0]?.lines[0];
      const single = /^\d{1,2}\.\s+\p{Lu}/u.test(text) && next && !readMark(next.text);
      const alone = groups[index - 1]?.cells[0]?.lines.every((line) => !readMark(line.text));
      if (short && text.length <= 80 && (chapter || (single && alone))) {
        const level = sizes.length + (chapter?.[1]!.split('.').length ?? 1);
        blocks.push({ kind: 'heading', level, text, page });
        continue;
      }
      const depth = Math.max(0, Math.round((begin.x - margin) / (size * 1.6)) - 1);
      if (found) blocks.push({ kind: 'item', depth, text: found.rest, page });
      // Many files draw the signs of a list instead of writing them. Then only the indent is left.
      else if (begin.x > margin + size * 0.9 && begin.x < margin + size * 9 && lines.length < 6) {
        blocks.push({ kind: 'item', depth, text, page });
      } else {
        const last = blocks.at(-1);
        const goesOn =
          last?.kind === 'text' &&
          last.page !== page &&
          !/[.!?:।]$/.test(last.text) &&
          /^\p{Ll}/u.test(text);
        if (goesOn) last.text = `${last.text} ${text}`;
        else blocks.push({ kind: 'text', text, page });
      }
    }
  }
  return blocks;
}
