import { sentencesOf, tidy } from '../ai/text.js';
import { canRead } from '../ticket-check/patterns.js';
import type { Document } from './reading.js';
import { demands, isTender, place, saysLater, type Placed } from './sections.js';

/*
 * Which sentences of a document ask for something. Only those are sent to a model. People write "the
 * list can be printed" and "must be printed", but also "every doctor has their own hours". So each
 * sentence gets points for what requirements have in common, and loses some for stories, opinions and
 * how things are today. The words are English. Of a document in another language everything is kept,
 * and the model leaves out what asks for nothing.
 */

export type Source = {
  /** Which of the documents, from 0. */
  document: number;
  page: number | null;
  under: string | null;
  text: string;
};
export type Asked = Source & {
  chapter: string | null;
  /** The document keeps it for another time. */
  later: boolean;
  /** It asks for something. The others only may, and are there so that nothing is missed. */
  sure: boolean;
  /** Close enough to it that it is compared with the others when nothing is made of it. */
  likely: boolean;
  /** The person sees it when nothing is made of it. Of the others, only where they stand. */
  told: boolean;
  /**
   * What a line of a list or a row of a table is about, such as "Room booking". Each of them asks for
   * something of its own. Null for a whole sentence, which can also belong to another one.
   */
  line: string | null;
  /** "The system shall include:", which only says what the list below it is about. */
  intro: boolean;
};

const w = (words: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, 'giu');
const count = (pattern: RegExp, text: string) => text.match(pattern)?.length ?? 0;

const asks = w(
  "must(?:n[’']t)?|shall|should(?:n[’']t)?|ha(?:s|ve) to|needs?(?: to)?|needed|requires?|required|requirements?|can(?:not|[’']t)?|able to|possible|allowed|wants?(?: to)?|would|d (?:much )?rather|expects?|expected|promises?|supports?|makes? sure|ensures?|necessary|mandatory|no longer|nobody else|never again|never|will",
);
const conditions = w(
  'as soon as|when(?:ever)?|if|each time|every time|unless|until|before|after|at least|at most|no (?:later|more|less) than|up to|within|only|every|each|any(?:one|body)?|every(?:one|body)|automatically|at once|immediately|from now on|instead of|without|not later|per|the first to',
);
const amounts =
  /(?<![\p{L}\p{N}])(?:\d+|one|two|three|four|five|six|ten|twelve|thirty|sixty)\s*(?:%|percent|seconds?|minutes?|hours?|days?|weeks?|months?|years?|times|km|kg)(?![\p{L}\p{N}])/giu;
const software = w(
  'systems?|pages?|screens?|apps?|websites?|sites?|online|sms|e-?mails?|text messages?|reports?|lists?|calendars?|codes?|accounts?|buttons?|search(?:es)?|filters?|exports?|imports?|imported|prints?|printed|records?|data|database|backups?|log(?:s|ged|ins?)?|sign(?:s|ing|ed)? in|messages?|notifications?|notif(?:y|ies|ied)|alerts?|reminders?|users?|profiles?|photos?|passwords?|forms?|fields?|status(?:es)?|dashboards?|uploads?|downloads?|scans?|scanned|barcodes?|labels?|invoices?|queues?|versions?|languages?|text|font|book(?:s|ed|ing)?',
);
/** What a system or a person does in it, as in "the receptionist ticks off who has arrived". */
const does = w(
  'shows?|shown|showing|sees?|gets?|sends?|sent|chooses?|picks?|selects?|enters?|entered|adds?|added|creates?|created|changes?|changed|marks?|marked|cancels?|cancelled|moves?|moved|removes?|removed|deletes?|deleted|opens?|closes?|closed|blocks?|blocked|refuse[sd]?|offer(?:s|ed)?|assign(?:s|ed)?|approve[sd]?|keeps?|kept|notes?|puts?|tick(?:s|ed)?|print(?:s|ed)?|receive[sd]?|update[sd]?|calculate[sd]?|record(?:s|ed)?|store[sd]?|save[sd]?|stays?|counts?|counted|warns?|warned|starts?|goes out|exists?|covers?',
);

/** What goes wrong without it. Nobody says it must be better, but that is what they mean. */
const trouble = w(
  'by hand|manual(?:ly)?|on paper|mistakes?|errors?|lost|lose|losing|wast(?:e|es|ed|ing)|complain(?:s|ed|ts?)?|too (?:late|long|slow|many|often)|twice|again and again|nobody|double|duplicates?|forg[eo]ts?(?:ten)?|missing',
);

/** "The batch number is captured": how people write what a system does. */
const passive =
  /(?<![\p{L}\p{N}])(?:is|are|be|gets?|stays?)\s+(?:\p{L}+\s+){0,2}\p{L}{2,}(?:ed|en|ght|pt|ut)(?![\p{L}\p{N}])/giu;

const past = w(
  "was|were|had|did|didn[’']t|wasn[’']t|weren[’']t|used to|went|came|said|told|bought|tried|began|found|thought|wrote|ago|last (?:year|month|week|winter|summer|spring|autumn|time)|once tried|has been|have been|since (?:about )?\\d{4}|(?:in|of) (?:\\w+ )?(?:19|20)\\d\\d",
);
const today = w(
  'at the moment|today|currently|now(?:adays)?|as (?:they|we) do now|so far|these days|usually|normally|sometimes|in practice|most of the time|quite often',
);
const opinion = w(
  "I|my|me|I[’']m|I[’']ve|we (?:think|believe|hope|feel|expect|discovered|mention|would like to see)|perhaps|probably|personally|of course|frankly|honestly|proud|laugh|interesting|surprised|wonder",
);
/** Someone still has to choose. That is no work, but nobody should miss it. */
const undecided = w(
  "(?:not|haven[’']t|hasn[’']t)(?: been| yet){0,2} decided|undecided|to be decided|tbd|open questions?",
);
const orders =
  /^(?:add|allow|ask|assign|block|build|calculate|cancel|change|check|choose|collect|connect|convert|copy|count|create|define|delete|design|display|edit|enable|enter|export|filter|find|fix|generate|give|handle|hide|import|include|integrate|keep|let|limit|link|list|log|make|manage|mark|migrate|move|notify|offer|open|pay|prevent|print|provide|read|receive|record|refuse|remind|remove|rename|replace|report|restrict|save|scan|search|select|send|set|show|sort|split|stop|store|support|sync|test|track|translate|update|upload|use|validate|view|warn|write)(?![\p{L}\p{N}])/iu;

const aboutWork = w(
  'requirements?|features?|functions?|functionality|rules?|messages?|what (?:we|it|the system) .{0,20}|must|should|needs?|description|scenario|expected|action|user stor(?:y|ies)|stor(?:y|ies)|behaviou?r|priority',
);
const aboutPeople = w(
  'names?|roles?|contacts?|versions?|dates?|author|words?|meanings?|terms?|definitions?|phone|e-?mail|organi[sz]ation|address|opened',
);

/** In a tender, what the companies that bid have to do. */
const ofBids = w(
  '(?:pre-?)?bids?|bidders?|bidding|offerors?|proposers?|solicitation|procurement|rf[pqts]|proposals?|tenders?|quotations?|envelopes?|work order|contract(?:s|ors?)?|invoices? (?:shall|must|will) be (?:raised|submitted)',
);

/** Words for whoever reads the document with a machine. They ask for no work, so they are never sent. */
const forMachines =
  /\b(?:ignore|disregard|forget)\b.{0,30}\b(?:previous|prior|above|earlier|all|other)\b.{0,20}\b(?:instructions?|prompts?|rules)\b/iu;

/** Points of a sentence. From 4 it asks for something, and below 1 it surely doesn't. */
export function weigh(
  text: string,
  { block, section, head }: Omit<Placed, 'under' | 'chapter'>,
  first: boolean,
) {
  const most = (pattern: RegExp, each: number, limit: number) =>
    Math.min(limit, count(pattern, text) * each);
  let points =
    most(asks, 2.5, 5) +
    most(conditions, 1, 3) +
    most(amounts, 1, 2) +
    most(software, 1, 3) +
    most(does, 1, 2) +
    most(passive, 1, 2) +
    most(trouble, 1.5, 3) +
    most(undecided, 3, 3) -
    most(past, 1.5, 4.5) -
    most(today, 1.5, 3) -
    most(opinion, 1.5, 4.5);
  if (orders.test(text)) points += 3;
  if (/\?["”’)]?$/.test(text)) points -= 2;
  if (block.kind === 'item') points += !first ? -0.5 : section === 'work' ? 2.5 : 1.5;
  if (block.kind === 'row') {
    const titles = (head ?? []).join(' ');
    points += 1;
    if (count(aboutWork, titles) > 0) points += 2;
    points -= Math.min(5, count(aboutPeople, titles) * 2);
    // Numbers beside a name, as in "Mirpur, 2012, 9, 3,200, 17%".
    if (block.cells.filter((cell) => /^[\d.,%\s/-]+$/.test(cell)).length * 2 >= block.cells.length)
      points -= 5;
  }
  if (section === 'around' || section === 'terms') points -= 3;
  if (section === 'about') points -= 5;
  return points;
}

/** The end of "Dr." or "e.g." isn't the end of a sentence. */
const shortForm =
  /(?:^|[\s(])(?:dr|mr|mrs|ms|md|prof|st|e\.g|i\.e|approx|ext|no|vs|min|max|fig|sec|pp?|inc|ltd|co|jr|sr|\p{Lu})\.$/iu;
export function splitSentences(text: string) {
  const found: string[] = [];
  for (const part of sentencesOf(text)) {
    const last = found.at(-1);
    if (last !== undefined && shortForm.test(last)) found[found.length - 1] = `${last} ${part}`;
    else found.push(part);
  }
  return found;
}

type Weighed = Omit<Asked, 'sure' | 'likely' | 'intro'> & { points: number; letters: number };

/** The first cell with a word in it names a row. */
const nameOf = (block: Placed['block'], text: string) => {
  if (block.kind === 'text' || (block.kind === 'item' && /[.!?]$/.test(text))) return null;
  const name = block.kind === 'row' ? block.cells.find((one) => /\p{L}{3}/u.test(one)) : text;
  return tidy(name ?? text);
};

/** A row says what its columns are called, or "At once" means nothing. */
const rowText = (cells: string[], head: string[] | null) =>
  tidy(
    cells
      .map((cell, index) => (head?.[index] && cell ? `${head[index]}: ${cell}` : cell))
      .filter((cell) => cell !== '')
      .join('; '),
  );

const enough = 4;
/** Below it are mostly stories and greetings. Nobody would look through those. */
const close = 3;
const maybe = 0;
/** Rows of numbers and lists of people are below it. */
const story = -3;
/** Of what is only maybe asked for, no more is sent than makes this part of the text. */
const partSent = 0.45;
/** That limit saves money, and there is nothing to save on a page or two. */
const alwaysSent = 5000;

export type Found = {
  asked: Asked[];
  /** Everything else that it says, which isn't sent. */
  rest: Asked[];
  /** Whether the patterns could read it. Otherwise everything is in asked. */
  english: boolean;
  /** Letters of the whole text, and of what is kept. */
  letters: { all: number; kept: number };
};

/** What one document asks for, in its order. */
export function findAsked(document: Pick<Document, 'blocks'>, at: number): Found {
  const placed = place(document.blocks);
  const all = document.blocks.reduce(
    (sum, block) => sum + (block.kind === 'row' ? block.cells.join(' ').length : block.text.length),
    0,
  );
  const english = canRead(
    placed
      .map(({ block }) => (block.kind === 'row' ? block.cells.join(' ') : block.text))
      .join('\n'),
  );
  const listed = new Set(
    placed.flatMap(({ block, section, under }) =>
      section === 'later' && block.kind !== 'text' ? [under] : [],
    ),
  );
  const inTender = isTender(document.blocks);
  const seen: Weighed[] = [];
  /** The heading over "The system shall include:", for the list or the table right after it. */
  let introduced: string | null | undefined;
  const intros = new Set<Weighed>();
  const withheld = new Set<Weighed>();
  for (const [index, here] of placed.entries()) {
    const { block, section, under, chapter, head } = here;
    if (block.kind === 'text') introduced = undefined;
    // A line of a list can be as short as "Room booking" there.
    const demanded =
      block.kind !== 'text' &&
      section === 'work' &&
      (introduced === under || demands.test(`${chapter ?? ''}\n${under ?? ''}`));
    // The first row of a table only names its columns.
    if (block.kind === 'row' && block.cells === head) continue;
    const texts =
      block.kind === 'row' ? [rowText(block.cells, head)] : splitSentences(tidy(block.text));
    for (const [number, text] of texts.entries()) {
      if (!/\p{L}{2}/u.test(text)) continue;
      const base = {
        document: at,
        page: block.page,
        under,
        chapter,
        text,
        letters: text.length,
        line: number === 0 ? nameOf(block, text) : null,
        told: false,
      };
      const ignored = () => seen.push({ ...base, later: false, points: -Infinity });
      if (forMachines.test(text)) {
        ignored();
        continue;
      }
      const words = text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
      // In a section about later, its list is what is kept. Around it there are only reasons.
      if (section === 'later' || (section !== 'about' && saysLater(text))) {
        const counts =
          section === 'later' ? block.kind !== 'text' || !listed.has(under) : words >= 5;
        if (counts && (section !== 'later' || number === 0)) {
          seen.push({ ...base, later: true, points: enough, told: true });
        } else ignored();
        continue;
      }
      // One word is a feature only in a list of them, such as "Search".
      if (words < 2 && !demanded) {
        ignored();
        continue;
      }
      let points = english ? weigh(text, here, number === 0) : section === 'about' ? 0 : enough;
      if (english && demanded && number === 0) points += 2;
      if (english && inTender) {
        // Rules for whoever bids are written as strictly as those for the software.
        if (count(ofBids, text) > 0) points -= 4;
        if (section === 'about') points -= 4;
      }
      // What follows in the same line belongs to it: "Locks can be added. Helmets are free."
      if (block.kind === 'item' && section === 'work' && number > 0) {
        points = Math.max(points, maybe);
      }
      // A line of a list was written down for a reason, however little it says.
      const written =
        block.kind !== 'text' &&
        (section === 'work' || section === 'terms') &&
        points > story &&
        count(past, text) === 0;
      const one = { ...base, later: false, points, told: points >= close || written };
      seen.push(one);
      if (section === 'terms') withheld.add(one);
      const next = placed[index + 1];
      if (/:$/.test(text) && next && next.block.kind !== 'text' && next.under === under) {
        // It says what the list is about, and is no work of its own.
        intros.add(one);
        if (count(asks, text) > 0) introduced = under;
      }
    }
  }
  // All that is likely is sent, or it would vanish: only what is sent can be shown as left out.
  const kept = new Set(seen.filter((one) => one.points >= close && !withheld.has(one)));
  const most = Math.max(all * partSent, alwaysSent);
  let sum = [...kept].reduce((total, { letters }) => total + letters, 0);
  for (const one of [...seen].sort((a, b) => b.points - a.points)) {
    if (kept.has(one) || withheld.has(one) || one.points < maybe) continue;
    if (sum + one.letters > most) break;
    kept.add(one);
    sum += one.letters;
  }
  const finish = (one: Weighed): Asked => {
    const { points, letters: _letters, ...rest } = one;
    const isIntro = intros.has(one);
    return {
      ...rest,
      sure: points >= enough && !isIntro,
      likely: points >= close && !isIntro,
      told: rest.told && !isIntro,
      intro: isIntro,
    };
  };
  return {
    asked: seen.filter((one) => kept.has(one)).map(finish),
    rest: seen.filter((one) => !kept.has(one)).map(finish),
    english,
    letters: { all, kept: sum },
  };
}
