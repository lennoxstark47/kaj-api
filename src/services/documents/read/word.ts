import { unzipSync } from 'fflate';
import { SAXParser } from 'sax';
import { CantRead, countPages, readMark, tidy, type Block, type Read } from './shape.ts';

/*
 * Word files are zip files of XML. Kaj reads them itself, because it needs what libraries for showing
 * them leave out: where Word began a new page. It also unpacks only the four parts it needs, and never
 * more than their limit, so a small file can't fill the memory.
 */

const mostUnpacked = 60_000_000;

type Tag = { name: string; attributes: Record<string, string> };

/** Entities that a document declares itself are never filled in, so it can't grow while it is read. */
function parse(
  xml: string,
  on: { open(tag: Tag): void; close(name: string): void; text?(text: string): void },
) {
  // Pictures from old versions are kept in attributes, which can be long.
  const parser = new SAXParser(true, { maxBufferLength: mostUnpacked });
  parser.onerror = (error) => {
    throw error;
  };
  parser.onopentag = (tag) => on.open(tag);
  parser.onclosetag = (name) => on.close(name);
  if (on.text) {
    parser.ontext = (text) => on.text!(text);
    parser.oncdata = (text) => on.text!(text);
  }
  parser.write(xml).close();
}

function unpack(bytes: Uint8Array) {
  const wanted = (names: string[]) => {
    let size = 0;
    const files = unzipSync(bytes, {
      filter: ({ name, originalSize }) => {
        if (!names.includes(name)) return false;
        size += originalSize;
        if (size > mostUnpacked) throw new CantRead('huge');
        return true;
      },
    });
    return names.map((name) => (files[name] ? new TextDecoder().decode(files[name]) : null));
  };
  const [links, about] = wanted(['_rels/.rels', 'docProps/app.xml']);
  // Nearly always word/document.xml, but the file itself says which one it is.
  const main =
    /<Relationship\b[^>]*\/officeDocument"[^>]*>/
      .exec(links ?? '')?.[0]
      .match(/Target="\/?([^"]+)"/)?.[1] ?? 'word/document.xml';
  const folder = main.slice(0, main.lastIndexOf('/') + 1);
  const [document, styles] = wanted([main, `${folder}styles.xml`]);
  if (!document) throw new CantRead('broken');
  return { document, styles, about };
}

type Style = { level: number | null; list: boolean };

/** What the names of styles mean. A style takes from the one it is based on what it doesn't say. */
function readStyles(xml: string | null) {
  type Raw = { name: string; base: string | null; level: number | null; list: boolean };
  const all = new Map<string, Raw>();
  let now: Raw | null = null;
  if (xml) {
    parse(xml, {
      open({ name, attributes }) {
        const value = attributes['w:val'] ?? '';
        if (name === 'w:style') {
          now = { name: '', base: null, level: null, list: false };
          all.set(attributes['w:styleId'] ?? '', now);
        } else if (!now) return;
        else if (name === 'w:name') now.name = value;
        else if (name === 'w:basedOn') now.base = value;
        else if (name === 'w:outlineLvl') now.level = Number(value) + 1;
        else if (name === 'w:numPr') now.list = true;
      },
      close(name) {
        if (name === 'w:style') now = null;
      },
    });
  }
  return (id: string): Style => {
    let [level, list]: [number | null, boolean] = [null, false];
    let next: string | null = id;
    for (let steps = 0; next !== null && steps < 12; steps += 1) {
      const style = all.get(next);
      const name = style?.name ?? next;
      // Its name is "heading 1" in every language, whatever people see.
      const heading = /^heading ?(\d)$/i.exec(name);
      if (level === null) {
        if (heading) level = Number(heading[1]);
        else if (/^title$/i.test(name)) level = 1;
        else if (style?.level && style.level <= 9) level = style.level;
      }
      list ||= (style?.list ?? false) || /^list (?:bullet|number|paragraph)/i.test(name);
      next = style?.base ?? null;
    }
    return { level, list: list && level === null };
  };
}

type Paragraph = {
  text: string;
  style: string;
  outline: number | null;
  /** How deep in a list, if the paragraph says so itself. */
  depth: number | null;
  numbered: boolean;
  page: number;
  /** Whether everything in it is bold. */
  bold: boolean;
};

const wordsOf = (block: Block) => (block.kind === 'row' ? block.cells : [block.text]);

export function readWord(bytes: Uint8Array): Read {
  const { document, styles, about } = unpack(bytes);
  const styleOf = readStyles(styles ?? null);
  // Word writes where each page began when it last showed the file. Other programs only write the
  // breaks that a person put in, which say nothing if there are none.
  const shown = document.includes('<w:lastRenderedPageBreak');
  const forced = /<w:br\b[^>]*w:type="page"/.test(document);
  let page = 1;

  const blocks: Block[] = [];
  /** A text box holds paragraphs inside a paragraph. */
  const open: Paragraph[] = [];
  /** The tables we are in, the innermost last. Each cell holds what it would be outside a table. */
  const tables: { first: boolean; cells: Block[][]; page: number }[] = [];
  /** Where a block goes: into the cell that is open at this depth, or else the document. */
  const place = (depth: number) => tables[depth - 1]?.cells.at(-1) ?? blocks;
  let skipping = 0;
  let inRun = false;
  let runBold = false;
  let inText = false;

  const finish = (paragraph: Paragraph) => {
    const text = tidy(paragraph.text);
    if (text === '') return;
    const here = place(tables.length);
    const { level, list } = styleOf(paragraph.style);
    const at = paragraph.page;
    const heading = paragraph.outline ?? level;
    if (heading !== null)
      return void here.push({ kind: 'heading', level: heading, text, page: at });
    const found = readMark(text);
    if (paragraph.numbered || list || found) {
      const rest = found && !paragraph.numbered ? found.rest : text;
      here.push({ kind: 'item', depth: paragraph.depth ?? 0, text: rest, page: at });
      return;
    }
    // People who don't use styles make a line bold.
    const short = text.length <= 80 && !/[.!?;,।]$/.test(text);
    here.push(
      paragraph.bold && short
        ? { kind: 'heading', level: 8, text: text.replace(/:$/, ''), page: at }
        : { kind: 'text', text, page: at },
    );
  };

  parse(document, {
    open({ name, attributes }) {
      if (skipping > 0) return void (skipping += 1);
      const value = attributes['w:val'];
      const now = open.at(-1);
      switch (name) {
        // The same again for programs that don't know the first version of it.
        case 'mc:Fallback':
        case 'w:del':
          skipping = 1;
          break;
        case 'w:p':
          open.push({
            text: '',
            style: 'Normal',
            outline: null,
            depth: null,
            numbered: false,
            page,
            bold: true,
          });
          break;
        case 'w:pStyle':
          if (now) now.style = value ?? 'Normal';
          break;
        case 'w:outlineLvl':
          if (now && Number(value) < 9) now.outline = Number(value) + 1;
          break;
        case 'w:numId':
          // 0 takes away the list that the style gives.
          if (now) now.numbered = value !== '0';
          break;
        case 'w:ilvl':
          if (now) now.depth = Number(value) || 0;
          break;
        case 'w:r':
          inRun = true;
          runBold = false;
          break;
        case 'w:b':
          if (inRun) runBold = value === undefined || !/^(?:0|false|off)$/.test(value);
          break;
        case 'w:t':
          inText = true;
          break;
        case 'w:tab':
          if (now && inRun) now.text += ' ';
          break;
        case 'w:br':
          if (attributes['w:type'] !== 'page') {
            if (now) now.text += ' ';
            break;
          }
          if (shown) break;
          page += 1;
          if (now && now.text.trim() === '') now.page = page;
          break;
        case 'w:lastRenderedPageBreak':
          page += 1;
          if (now && now.text.trim() === '') now.page = page;
          break;
        case 'w:tbl':
          tables.push({ first: true, cells: [], page });
          break;
        case 'w:tr':
          Object.assign(tables.at(-1) ?? {}, { cells: [], page });
          break;
        case 'w:tc':
          tables.at(-1)?.cells.push([]);
          break;
      }
    },
    close(name) {
      if (skipping > 0) return void (skipping -= 1);
      if (name === 'w:t') inText = false;
      else if (name === 'w:r') inRun = false;
      else if (name === 'w:p') finish(open.pop()!);
      else if (name === 'w:tr') {
        const table = tables.at(-1);
        if (!table || table.cells.length === 0) return;
        const { cells, first, page: at } = table;
        table.cells = [];
        const outside = place(tables.length - 1);
        const texts = cells.map((cell) => tidy(cell.flatMap(wordsOf).join(' ')));
        // One cell is a frame around text, which is read as if there were none.
        if (cells.length === 1) outside.push(...cells[0]!);
        else if (texts.some((text) => text !== '')) {
          table.first = false;
          outside.push({ kind: 'row', cells: texts, first, page: at });
        }
      } else if (name === 'w:tbl') tables.pop();
    },
    text(text) {
      const now = open.at(-1);
      if (skipping > 0 || !inText || !now) return;
      if (now.text.trim() === '') now.page = page;
      now.text += text;
      if (text.trim() !== '' && !runBold) now.bold = false;
    },
  });

  if (blocks.length === 0) throw new CantRead('empty');
  const counted = countPages(blocks);
  const paged = shown || forced;
  if (paged) return { pages: page, paged, empty: [], blocks };
  // Some programs count the pages without saying where they begin.
  const said = Number(/<Pages>(\d{1,5})<\/Pages>/.exec(about ?? '')?.[1] ?? 0);
  return {
    pages: Math.max(said, counted),
    paged,
    empty: [],
    blocks: blocks.map((block) => ({ ...block, page: null })),
  };
}
