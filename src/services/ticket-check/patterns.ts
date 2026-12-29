import type { z } from 'zod';
import type { issueType, ticketFinding } from '../../contract/index.js';
import { withoutFiles } from '../ai/text.js';

/*
 * What could be clearer in a ticket, found by patterns. No model is asked. The words are the list in
 * docs/phases/phase-12.md, which the user chose after a trial on real tickets. They are English. A
 * ticket in another language is translated first, if someone asks for it: see translate.ts. Until then
 * Kaj says nothing about it, which is better than saying something wrong.
 */

type IssueType = z.infer<typeof issueType>;
export type Finding = z.infer<typeof ticketFinding>;
export type Ticket = { type: IssueType; title: string; description: string };

const mostFindings = 3;
const fewestWords = 8;
const fewestPieces = 3;
/** As many as an issue is offered at once. A longer list is better split by a person. */
const mostPieces = 20;
const longestTitle = 255;
/** A paragraph from here on may hold several pieces of work that patterns don't see. */
const longParagraph = { words: 40, sentences: 3 };

const saysEnd =
  /(?<![\p{L}\p{N}])(?:done when|finished when|acceptance|check|expected|wanted|should|must|can['’]t|so that)(?![\p{L}\p{N}])/iu;
/** A rule that will hold is an end too: "A late change is refused, so nobody's edit is lost." */
const saysRule =
  /(?<![\p{L}\p{N}])(?:refuses|refused|nobody|not at all|the tests|returns (?:an?|the|\d+))(?![\p{L}\p{N}])/iu;
/** Whoever knows why a bug happens, or how to fix it, doesn't need to see it first. */
const saysCause =
  /(?<![\p{L}\p{N}])(?:cause:|caused by|suggested fix|the fix is)(?![\p{L}\p{N}])/iu;
const saysSteps =
  /(?<![\p{L}\p{N}])(?:steps|when i|expected|instead|what happens|happened|to reproduce|found (?:on|in|while)|should)(?![\p{L}\p{N}])/iu;
const vagueWords =
  /(?<![\p{L}\p{N}])(?:improve|better|properly|etc|nicer|user-friendly|as needed|and so on|somehow|optimi[sz]e|clean up|various)(?![\p{L}\p{N}])/giu;
/** "As a developer, I can ..." says what will be possible, and that is an end. */
const story = /(?:^|\n)[*_ \t]*as an? [^\n]{1,200}?,? i can(?![\p{L}\p{N}])/iu;

const orders =
  'add|allow|ask|assign|build|calculate|change|check|choose|clean|close|connect|copy|count|create|delete|disable|display|draw|email|enable|explain|export|find|fix|give|hide|import|include|inform|keep|let|link|list|log|make|mark|move|notify|open|pay|print|read|record|refund|refuse|reject|remove|rename|replace|return|save|search|send|set|show|sort|split|start|stop|store|support|tell|test|update|upload|use|warn|write';
const order = new RegExp(`^(?:${orders})(?![\\p{L}\\p{N}'’-])`, 'iu');
const andOrder = new RegExp(`,\\s+(?:and|then|and then)\\s+(?=(?:${orders})\\s)`, 'iu');

const listItem = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/u;
const checkbox = /^\s*[-*+]\s+\[[ xX]\]/u;
/** A heading or a label, also in bold: "## Check", "**Done when:** all are listed", "Steps:". */
const label =
  /^[\s#*_]*(done when|finished when|acceptance(?: criteria)?|checks?|expected|wanted|steps(?: to reproduce)?|to reproduce|happened|what happens)[*_\s]*(?::[*_\s]*(.*))?$/iu;
const heading = /^\s*(?:#{1,6}\s|\*\*|__)/u;

const endLabels = /^(?:done|finished|acceptance|check|expected|wanted)/;
const bugLabels = /^(?:steps|to reproduce|expected|happened|what happens)/;

/** “one”, “two” and “three” */
function quoted(words: string[]) {
  const all = [...new Set(words)].map((word) => `“${word}”`);
  const last = all.pop()!;
  return all.length > 0 ? `${all.join(', ')} and ${last}` : last;
}
const finish = (labels: string[]) =>
  `Finish ${quoted(labels.map((name) => name.charAt(0).toUpperCase() + name.slice(1)))}.`;

type Line = { text: string; label: { name: string; rest: string } | null };

function readLines(description: string): Line[] {
  // What is inside code says nothing about how the ticket is written.
  const lines = withoutFiles(description).normalize('NFC').split(/\r?\n/);
  let code = false;
  const kept: Line[] = [];
  for (const text of lines) {
    if (/^\s*(?:```|~~~)/.test(text)) {
      code = !code;
      continue;
    }
    if (code) continue;
    const found = listItem.test(text) ? null : label.exec(text);
    kept.push({
      text,
      label: found && { name: found[1]!.toLowerCase(), rest: (found[2] ?? '').trim() },
    });
  }
  return kept;
}

/** "Done when:" with nothing after it is what Kaj added, and still has to be finished. */
function splitEmptyLabels(lines: Line[]) {
  const empty: string[] = [];
  const filled = lines.filter((line, index) => {
    if (!line.label || line.label.rest !== '') return true;
    let after = index + 1;
    while (after < lines.length && lines[after]!.text.trim() === '') after += 1;
    const next = lines[after];
    if (next && !next.label && !heading.test(next.text)) return true;
    empty.push(line.label.name);
    return false;
  });
  return { empty, filled };
}

const withoutMarks = (text: string) =>
  text
    .replace(/\*\*|__|`/g, '')
    .replace(/^\s*\d+(?:\.\d+)+\s+/, '')
    .trim();

export function asTitle(text: string) {
  const plain = withoutMarks(text).replace(/[\s.!;,:।॥]+$/u, '');
  const title = plain.charAt(0).toUpperCase() + plain.slice(1);
  return title.length > longestTitle ? `${title.slice(0, longestTitle - 1).trimEnd()}…` : title;
}

/** Orders in lists and in sentences. What is under "Check" or "Steps" isn't work of its own. */
function findPieces(lines: Line[]) {
  const items: string[] = [];
  const sentences: { text: string; order: boolean }[] = [];
  /** Under a label alone, until the next heading. After "Check: all pass", until an empty line. */
  let inside: 'section' | 'paragraph' | null = null;
  for (const line of lines) {
    if (line.label) {
      inside = line.label.rest === '' ? 'section' : 'paragraph';
      continue;
    }
    if (heading.test(line.text)) inside = null;
    if (inside === 'paragraph' && line.text.trim() === '') inside = null;
    if (inside || checkbox.test(line.text)) continue;
    const item = listItem.exec(line.text);
    if (item) {
      const text = withoutMarks(item[1]!);
      if (order.test(text)) items.push(text);
      continue;
    }
    for (const sentence of withoutMarks(line.text).split(/(?<=[.!?])\s+/u)) {
      for (const text of sentence.split(andOrder)) {
        if (order.test(text)) sentences.push({ text, order: true });
        else if (/\sshould\s/iu.test(text)) sentences.push({ text, order: false });
      }
    }
  }
  // A list says it all. A sentence before it only introduces it.
  if (items.length >= fewestPieces) return asTitles(items);
  // "Customers should get their money back" is a piece beside two orders, but not work by itself.
  const given = items.length + sentences.filter((sentence) => sentence.order).length;
  if (given < fewestPieces - 1) return [];
  return asTitles([...sentences.map((sentence) => sentence.text), ...items]);
}

const asTitles = (texts: string[]) => [...new Set(texts.map(asTitle))].slice(0, mostPieces);

const wordsIn = (text: string) =>
  text.match(/[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu)?.length ?? 0;

/** Whether a model could find pieces of work that patterns can't, so that it is worth offering. */
export function hasLongParagraph({ type, description }: Ticket, findings: Finding[]) {
  if (type === 'bug' || type === 'epic' || type === 'subtask') return false;
  if (findings.some((finding) => finding.kind === 'pieces')) return false;
  const text = splitEmptyLabels(readLines(description))
    .filled.map((line) => (line.label || listItem.test(line.text) ? '' : line.text))
    .join('\n');
  return text
    .split(/\n\s*\n/)
    .some(
      (paragraph) =>
        wordsIn(paragraph) >= longParagraph.words &&
        paragraph.split(/(?<=[.!?])\s+/u).length >= longParagraph.sentences,
    );
}

/** Whether most of the letters are Latin ones. */
export function isLatin(text: string) {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  return letters === 0 || latin * 2 >= letters;
}

/**
 * Whether Kaj can say anything about this text. A few names in another script don't matter. In a
 * mixed sentence, such as "Refund হলে order history তে দেখাতে হবে", the English words are longer, but
 * the ones that say what to do are not English. So words are counted, not letters.
 */
export function canRead(text: string) {
  const words = text.match(/[\p{L}\p{M}]+/gu) ?? [];
  const others = words.filter((word) => !isLatin(word)).length;
  return others * 4 <= words.length;
}

const describeIt: Finding = {
  kind: 'short',
  title: 'Describe what should happen',
  detail: 'Someone who wasn’t there may not know what to do.',
  add: null,
  pieces: [],
  words: [],
};
const askForSteps = (started: string[]): Finding => ({
  kind: 'steps',
  title: 'It doesn’t say how to see the bug',
  detail:
    started.length > 0 ? finish(started) : 'Add the steps, what you expected and what happened.',
  add: started.length > 0 ? null : 'Steps:\nExpected:\nHappened:',
  pieces: [],
  words: [],
});

/**
 * The findings, the most useful first, or null if this ticket isn't checked. An epic is a group, and
 * a subtask is read with its parent, so for both of them short is fine.
 */
export function checkTicket(ticket: Ticket, dismissed: Finding['kind'][] = []): Finding[] | null {
  const all = `${ticket.title}\n${ticket.description}`;
  if (ticket.type === 'epic' || ticket.type === 'subtask') return null;
  const { empty, filled } = splitEmptyLabels(readLines(ticket.description));
  const text = filled.map((line) => line.text).join('\n');
  // Nothing is written yet, in any language. One hint says it all, and there is nothing to ask AI.
  if (text.trim() === '' && empty.length === 0) {
    const hint = ticket.type === 'bug' ? askForSteps([]) : describeIt;
    return dismissed.includes(hint.kind) ? [] : [hint];
  }
  if (!canRead(all)) return null;
  const found: Finding[] = [];

  const known = ticket.type === 'bug' && saysCause.test(text);
  const noSteps = ticket.type === 'bug' && !known && !saysSteps.test(text);
  if (noSteps) {
    const started = empty.filter((name) => bugLabels.test(name));
    found.push(askForSteps(started));
  }
  const hasChecklist = filled.some((line) => checkbox.test(line.text));
  // What was expected is also the end of a bug, so one finding is enough.
  const ends = hasChecklist || [saysEnd, saysRule, story].some((words) => words.test(text));
  if (!noSteps && !known && !ends) {
    const started = empty.filter((name) => endLabels.test(name));
    found.push({
      kind: 'end',
      title: 'How will you know it’s finished?',
      detail:
        started.length > 0
          ? finish(started)
          : 'Add one sentence that anyone can check. For example: “Done when: a customer can download the invoice as a PDF.”',
      add: started.length > 0 ? null : 'Done when:',
      pieces: [],
      words: [],
    });
  }
  const pieces = ticket.type === 'bug' ? [] : findPieces(filled);
  if (pieces.length >= fewestPieces) {
    found.push({
      kind: 'pieces',
      title: `This looks like ${pieces.length} pieces of work`,
      detail: null,
      add: null,
      pieces,
      words: [],
    });
  }
  const plain = `${ticket.title}\n${text}`.replace(/`[^`\n]*`/g, ' ');
  const words = [...new Set((plain.match(vagueWords) ?? []).map((word) => word.toLowerCase()))];
  if (words.length > 0) {
    found.push({
      kind: 'vague',
      title: `${quoted(words.slice(0, 3))} can mean many things`,
      detail: 'Say what will be different.',
      add: null,
      pieces: [],
      words,
    });
  }
  // Words in code count here, so a ticket that names a function isn't called short for it.
  if (wordsIn(`${ticket.title} ${text}`) < fewestWords) {
    found.push({
      kind: 'short',
      title: 'It’s very short',
      detail: 'Someone who wasn’t there may not know what to do.',
      add: null,
      pieces: [],
      words: [],
    });
  }
  return found.filter((finding) => !dismissed.includes(finding.kind)).slice(0, mostFindings);
}
