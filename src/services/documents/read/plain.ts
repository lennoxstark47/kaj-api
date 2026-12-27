import { CantRead, countPages, readMark, tidy, type Block, type Read } from './shape.ts';

/* Markdown and plain text. */

/** From 80 to 9f in the letters of Windows. Node reads these places as signs that show nothing. */
const windows = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

/** UTF-8, or what older programs on Windows write. */
export function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (bytes.includes(0)) throw new CantRead('broken');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return Buffer.from(bytes)
      .toString('latin1')
      .replace(/[\u0080-\u009f]/g, (one) => windows[one.charCodeAt(0) - 0x80]!);
  }
}

/** Without the marks that only say how it looks. Names in code keep theirs, so they are never sent. */
const withoutMarks = (text: string) =>
  tidy(
    text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<\/?[a-z][^>]{0,200}>/gi, ' ')
      .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
      .replace(/(?<![\p{L}\p{N}*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu, '$1')
      .replace(/(?<![\p{L}\p{N}_])_(?=\S)([^_]+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, '$1')
      .replace(/\\([\\`*_{}[\]()#+.!|-])/g, '$1'),
  );

const cellsOf = (line: string) =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => withoutMarks(cell));

const rule = /^\s*(?:[-*_]\s*){3,}$/;
const tableRule = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const listItem = /^(\s*)(?:[-*+•‣▪◦●·–]|\(?(?:\d{1,3}|[a-zA-Z])[.)])\s+(.*)$/;

/**
 * A line by itself that reads like a heading: short, and not a sentence. Only in plain text, where
 * nothing else says so.
 */
export const looksLikeHeading = (line: string) =>
  line.length <= 80 && /^[\p{Lu}\p{Lo}\d]/u.test(line) && !/[.!?;,।]$/.test(line);

export function readPlain(bytes: Uint8Array, markdown: boolean): Read {
  let text = decode(bytes);
  if (markdown) text = text.replace(/^\ufeff?---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const lines = text.replace(/<!--[\s\S]*?-->/g, '').split(/\r\n|\r|\n/);
  const blocks: Block[] = [];
  /** How far each open item of the list is indented. */
  let list: number[] = [];
  /** What the next line may go on with. */
  let open: { text: string } | null = null;
  let code = false;
  let table = false;
  const add = (block: Block) => {
    blocks.push(block);
    open = block.kind === 'text' || block.kind === 'item' ? block : null;
  };

  for (const [index, raw] of lines.entries()) {
    const line = raw.replaceAll('\t', '    ');
    if (/^\s*(?:```|~~~)/.test(line)) {
      code = !code;
      open = null;
      continue;
    }
    if (code) continue;
    if (line.trim() === '') {
      open = null;
      table = false;
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading && markdown) {
      list = [];
      add({
        kind: 'heading',
        level: heading[1]!.length,
        text: withoutMarks(heading[2]!),
        page: null,
      });
      continue;
    }
    // A line of = or - under a line of text makes that a heading.
    const under = /^\s{0,3}(=+|-{2,})\s*$/.exec(line);
    const last = blocks.at(-1);
    if (under && open && last?.kind === 'text') {
      blocks.pop();
      list = [];
      add({
        kind: 'heading',
        level: under[1]!.startsWith('=') ? 1 : 2,
        text: last.text,
        page: null,
      });
      continue;
    }
    if (rule.test(line)) {
      open = null;
      continue;
    }
    if (table || (line.includes('|') && tableRule.test(lines[index + 1] ?? ''))) {
      if (!tableRule.test(line)) {
        add({ kind: 'row', cells: cellsOf(line), first: !table, page: null });
      }
      table = true;
      continue;
    }
    const item = listItem.exec(line);
    if (item) {
      const indent = item[1]!.length;
      while (list.length > 0 && list.at(-1)! >= indent) list.pop();
      const box = /^\[([ xX])\]\s+(.*)$/.exec(item[2]!);
      add({
        kind: 'item',
        depth: list.length,
        text: withoutMarks(box ? box[2]! : item[2]!),
        page: null,
        ...(box ? { done: box[1] !== ' ' } : {}),
      });
      list.push(indent);
      continue;
    }
    const words = withoutMarks(line.replace(/^\s*(?:>\s*)+/, ''));
    if (words === '') continue;
    // TypeScript doesn't see that add() sets it.
    const before = open as { text: string } | null;
    if (before) {
      before.text = `${before.text} ${words}`;
      continue;
    }
    if (!/^\s/.test(line)) list = [];
    const alone = (lines[index + 1] ?? '').trim() === '';
    const bold = /^\s*(\*\*|__)[^*_]+\1:?\s*$/.test(line);
    if (alone && (bold || (!markdown && looksLikeHeading(words)))) {
      add({ kind: 'heading', level: 7, text: words.replace(/:$/, ''), page: null });
    } else add({ kind: 'text', text: words, page: null });
  }

  const kept = blocks.filter((block) => block.kind === 'row' || block.text !== '');
  if (kept.length === 0) throw new CantRead('empty');
  // In plain text a sign can also begin a line that no list pattern above knows.
  if (!markdown) {
    for (const block of kept) {
      const found = block.kind === 'text' ? readMark(block.text) : null;
      if (found) Object.assign(block, { kind: 'item', depth: 0, text: found.rest });
    }
  }
  return { pages: countPages(kept), paged: false, empty: [], blocks: kept };
}
