import type { Placed } from '../documents/sections.js';
import type { Source } from '../documents/sentences.js';
import type { Drafted } from './tickets.js';

/* What code reads in the documents besides the work itself: how work is finished, and until when. */

const w = (words: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, 'iu');

const work = w(
  'tickets?|tasks?|issues?|cards?|work|features?|stor(?:y|ies)|nothing (?:is|counts as|gets) (?:done|finished|closed|complete)',
);
const finish = w('done|finish(?:es|ed)?|clos(?:e|es|ed|ing)|complet(?:e|es|ed)|sign(?:s|ed)? off');
const only = w("only|never|nobody (?:else|but)|may not|must not|not allowed|can(?:not|[’']t)");
const manager = w('(?:project |product |clinic |team )?(?:managers?|leads?|owners?)|pm');
const developers = w('developers?|engineers?|programmers?|the team');
const subtasks = w('sub-?tasks?|child(?:ren)? (?:tasks?|issues?)');
const review = w('review(?:s|ed)?|tested|approved');

export type Workflow = Drafted['workflow'][number]['id'];

/**
 * What a sentence says about finishing work. Kaj offers three such rules, and each is only an offer
 * until the person creates the project.
 */
export function workflowIn(text: string): Workflow[] {
  if (!work.test(text) || !finish.test(text)) return [];
  const found: Workflow[] = [];
  const managersOnly = w('only').test(text) && manager.test(text);
  const notDevelopers = developers.test(text) && only.test(text);
  if (managersOnly || notDevelopers) found.push('managers_finish');
  if (subtasks.test(text)) found.push('subtasks_first');
  if (
    review.test(text) &&
    /(?<!\p{L})(?:before|after|until|only when|once|unless)(?!\p{L})/iu.test(text)
  ) {
    found.push('review_first');
  }
  return found;
}

const months =
  'january|february|march|april|may|june|july|august|september|october|november|december';
const short = 'jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec';
const date = new RegExp(
  `(\\d{4})-(\\d{2})-(\\d{2})|(\\d{1,2})(?:st|nd|rd|th)?(?: of)? (${months}|${short})\\.?,? (\\d{4})|(${months}|${short})\\.? (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})`,
  'giu',
);
const due = w(
  'deadline|due|go(?:es)?[- ]live|live|launch(?:es|ed)?|ready|deliver(?:y|ed)?|target date|no later than|in (?:daily )?use|finished|released?|up and running|opens?|start(?:s|ed)? using',
);

/** Until when somebody can bid or ask, which is over before the work begins. */
const forBids = w(
  'submissions?|submit(?:s|ted|ting|tals?)?|addend(?:a|um)|bids?|bidders?|bidding|tenders?|proposals?|quotations?|rf[pqts]|queries|clarifications?|expressions? of interest',
);

/**
 * The date a sentence gives for the project to be ready, such as 2027-03-01. Of several, the last one
 * that has such a word before it in its part: "award 1 June 2026; launch 2 March 2027".
 */
export function deadlineIn(text: string): string | null {
  if (forBids.test(text)) return null;
  const found = text
    .split(';')
    .filter((part) => due.test(part))
    .flatMap((part) => {
      const all = [...part.matchAll(date)];
      if (all.length < 2) return all;
      return all.filter((one, at) => {
        const before = all[at - 1];
        return due.test(part.slice(before ? before.index + before[0].length : 0, one.index));
      });
    })
    .at(-1);
  if (!found) return null;
  const [, y, m, d, day1, month1, year1, month2, day2, year2] = found;
  const number = (name: string) =>
    months.split('|').findIndex((month) => month.startsWith(name.slice(0, 3).toLowerCase())) + 1;
  const [year, month, day] = y
    ? [Number(y), Number(m), Number(d)]
    : month1
      ? [Number(year1), number(month1), Number(day1)]
      : [Number(year2), number(month2!), Number(day2)];
  const made = new Date(Date.UTC(year, month - 1, day));
  return made.getUTCMonth() === month - 1 && made.getUTCDate() === day
    ? made.toISOString().slice(0, 10)
    : null;
}

const units = '(?:days?|weeks?|months?|years?)';
const amount = '(?:\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|twelve)';
const period = new RegExp(
  `(?<!\\p{L})(?:within|in|after|no (?:later|more) than|at most|up to)\\s+(?:(?:a|the) (?:period|maximum) of\\s+)?${amount}(?:\\s*(?:-|–|to|or)\\s*${amount})?\\s+(?:calendar |working |business )?${units}(?!\\p{L})`,
  'iu',
);
const whole = w(
  'project|solution|apps?|applications?|systems?|platform|software|websites?|sites?|portal|implementation|development|go[- ]?live|launch|delivery|(?:all|the) work',
);
const ready = w(
  'complet(?:e|es|ed|ion)|deliver(?:s|ed|y)?|finish(?:es|ed)?|ready|go(?:es)?[- ]?live|live|launch(?:es|ed)?|implement(?:ed|ation)?|deploy(?:ed|ment)?|in use',
);
const begin = new RegExp(
  '(?<!\\p{L})(?:from|of|after|following|since)\\s+(?:\\p{L}+\\s+){0,5}(?:orders?|award|contract|agreement|signing|signature|start|kick-?off|commencement|approval)(?!\\p{L})',
  'iu',
);
/** Whether it says how long the whole project may take: "within 3 months from the work order". */
export const saysHowLong = (text: string) =>
  !forBids.test(text) &&
  period.test(text) &&
  ready.test(text) &&
  (/(?<!\p{L})project(?!\p{L})/iu.test(text) || (whole.test(text) && begin.test(text)));

export type Told = {
  workflow: Drafted['workflow'];
  /** How long it may take, when no day is given. */
  howLong: Source | null;
  deadline: { day: string; source: Source } | null;
};

/** Looks at every sentence, also those that ask for nothing. The first one that says it counts. */
export function readWords(
  documents: { placed: Placed[]; index: number }[],
  split: (text: string) => string[],
): Told {
  const told: Told = { workflow: [], howLong: null, deadline: null };
  for (const { placed, index } of documents) {
    for (const { block, under, section } of placed) {
      const texts = block.kind === 'row' ? [block.cells.join(' ')] : split(block.text);
      for (const text of texts) {
        const source = { document: index, page: block.page, under, text };
        for (const id of workflowIn(text)) {
          if (!told.workflow.some((one) => one.id === id)) told.workflow.push({ id, source });
        }
        const day = section === 'about' ? null : deadlineIn(text);
        if (day && !told.deadline) told.deadline = { day, source };
        if (section !== 'about' && !told.howLong && saysHowLong(text)) told.howLong = source;
      }
    }
  }
  return told;
}
