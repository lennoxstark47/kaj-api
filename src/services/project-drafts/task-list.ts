import type { Document } from '../documents/reading.js';
import { isTender, place, type Placed } from '../documents/sections.js';
import type { Source } from '../documents/sentences.js';
import { epicName, titleFrom, typeOf, type Raw } from './tickets.js';

/*
 * A document that is a list of tasks already needs no AI: headings become epics and items become
 * tickets, as they are written.
 */

const orders =
  /^(?:add|allow|ask|assign|block|build|calculate|cancel|change|check|choose|clean|close|collect|configure|connect|convert|copy|create|define|delete|deploy|design|display|document|edit|enable|export|filter|find|fix|generate|handle|hide|implement|import|improve|install|integrate|keep|let|limit|link|list|log|make|manage|mark|merge|migrate|move|notify|offer|open|plan|prepare|prevent|print|provide|publish|read|record|refactor|refuse|remind|remove|rename|replace|report|research|restrict|review|save|scan|search|select|send|set|set up|show|sort|split|stop|store|support|sync|test|track|translate|update|upgrade|upload|use|validate|view|warn|write)(?!\p{L})/iu;
const story = /^as an? .{1,80}?,? i (?:want|can|need|would)/i;
const asks = /(?<!\p{L})(?:must|shall|should|needs? to|ha(?:s|ve) to)(?!\p{L})/iu;

/** "(5)", "[3 points]" or ", 2 pts" at the end of a title. A bare number needs its brackets. */
const points =
  /[\s,–:-]*(?:[([]\s*(\d{1,2})\s*(?:points?|pts?|sp)?\s*[)\]]|(?<=[\s,–:-])(\d{1,2})\s*(?:story )?(?:points?|pts?|sp))\s*$/i;
const tag = /^\[?(bug|defect|story|user story|task|chore|feature)\]?\s*[:\]–-]\s*/i;

function read(text: string): Pick<Raw, 'type' | 'title' | 'points' | 'notes'> {
  const found = points.exec(text);
  const size = found ? Number(found[1] ?? found[2]) : null;
  const rest = found ? text.slice(0, found.index) : text;
  const kind = tag.exec(rest)?.[1]?.toLowerCase();
  const words = rest.replace(tag, '').trim();
  const title = titleFrom(words);
  return {
    type: kind
      ? /bug|defect/.test(kind)
        ? 'bug'
        : /story|feature/.test(kind)
          ? 'story'
          : 'task'
      : typeOf(words),
    title,
    points: size,
    notes: title.endsWith('…') ? words : '',
  };
}

/** What the columns of a table of tasks are for. Null when it is another kind of table. */
function columnsOf(head: string[]) {
  const find = (names: RegExp) => head.findIndex((name) => names.test(name.trim()));
  const title = find(
    /^(?:tasks?|tickets?|(?:user )?stor(?:y|ies)|titles?|features?|items?|issues?|summary|work|what)$/i,
  );
  if (title < 0) return null;
  return {
    title,
    epic: find(/^(?:epics?|modules?|areas?|sections?|components?|themes?)$/i),
    points: find(/^(?:points?|story points|sp|size|estimate(?: \(points\))?)$/i),
    type: find(/^(?:type|kind)$/i),
    done: find(/^(?:done when|acceptance(?: criteria)?|definition of done|expected(?: result)?)$/i),
    notes: find(/^(?:description|details?|notes?|remarks?|comments?)$/i),
  };
}

const textOf = ({ block }: Placed) => (block.kind === 'row' ? block.cells.join(' ') : block.text);

/** Whether an item reads like the title of a task, and not like a sentence of a text. */
function isTask({ block, head }: Placed) {
  if (block.kind === 'row') return head !== null && columnsOf(head) !== null;
  if (block.kind !== 'item') return false;
  const { text } = block;
  const words = text.split(' ').length;
  return (
    block.done !== undefined ||
    points.test(text) ||
    story.test(text) ||
    (orders.test(text) && words <= 25) ||
    (words <= 12 && !/[.?!]$/.test(text) && !asks.test(text))
  );
}

/** The tickets of a document that is a list of tasks, or null when it isn't one. */
export function readTaskList(document: Document, index: number): Raw[] | null {
  // It can be made of lists, but of what a company has to offer.
  if (isTender(document.blocks)) return null;
  const placed = place(document.blocks).filter(({ section }) => section !== 'about');
  const isHead = ({ block, head }: Placed) => block.kind === 'row' && block.cells === head;
  const listed = placed.filter(
    (one) =>
      (one.block.kind === 'item' && one.block.depth === 0) ||
      (one.block.kind === 'row' && !isHead(one)),
  );
  const tasks = listed.filter(isTask);
  const letters = (all: Placed[]) => all.reduce((sum, one) => sum + textOf(one).length, 0);
  const prose = placed.filter(({ block }) => block.kind === 'text');
  if (tasks.length < 3 || tasks.length < listed.length * 0.8) return null;
  if (letters(prose) > letters(placed) * 0.35) return null;

  const tickets: Raw[] = [];
  let last: Raw | null = null;
  for (const one of placed) {
    const { block, under, chapter, section, head } = one;
    const text = textOf(one);
    if (isHead(one)) {
      last = null;
      continue;
    }
    const source: Source = { document: index, page: block.page, under, text };
    if (block.kind === 'text' || (block.kind === 'item' && block.depth > 0)) {
      // What stands below a task says more about it. What stands before the first is about the list.
      if (last && last.sources[0]!.under === under) {
        const line = block.kind === 'item' ? `${'  '.repeat(block.depth - 1)}- ${text}` : text;
        last.notes = last.notes === '' ? line : `${last.notes}\n${line}`;
      }
      continue;
    }
    if (!isTask(one)) {
      // One line among tasks that isn't one. It is kept, because leaving it out would hide it.
      tickets.push(
        (last = { ...base(source), ...read(text), epic: epicName(under, chapter), why: null }),
      );
      continue;
    }
    if (block.kind === 'row') {
      const columns = columnsOf(head!)!;
      const cell = (at: number) => (at < 0 ? '' : (block.cells[at] ?? ''));
      if (cell(columns.title) === '') continue;
      const own = read(cell(columns.title));
      const size = /^\d{1,2}$/.exec(cell(columns.points))?.[0];
      const kind = cell(columns.type).toLowerCase();
      last = {
        ...base(source),
        ...own,
        type: /bug|defect/.test(kind) ? 'bug' : /stor|feature/.test(kind) ? 'story' : own.type,
        points: size === undefined ? own.points : Number(size),
        doneWhen: cell(columns.done) || null,
        notes: [own.notes, cell(columns.notes)].filter((part) => part !== '').join('\n'),
        epic: cell(columns.epic).slice(0, 80) || epicName(under, chapter),
        why: section === 'later' ? 'later' : null,
      };
    } else {
      const done = block.done === true || /^(?:done|finished|completed?)$/i.test(under ?? '');
      last = {
        ...base(source),
        ...read(text),
        epic: epicName(under, chapter),
        why: done ? 'done' : section === 'later' ? 'later' : null,
      };
    }
    tickets.push(last);
  }
  // "- (5)" has points and no words.
  return tickets.filter(({ title }) => title !== '');
}

const base = (source: Source) => ({ doneWhen: null, byAi: false, sources: [source] });
