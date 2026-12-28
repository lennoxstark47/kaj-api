import type { Block } from './read/shape.ts';

/* What stands where in a document: the headings above each block, and what kind of section that is. */

export type SectionKind =
  /** Not about the work: words explained, people, versions of the document. */
  | 'about'
  /** Why, how it is today, and what a lawyer added. Now and then something is asked for here too. */
  | 'around'
  /** Of a tender: warranty, maintenance, who owns the work. Never sent to a model. */
  | 'terms'
  /** What is kept for another time. */
  | 'later'
  | 'work';

export type Placed = {
  block: Exclude<Block, { kind: 'heading' }>;
  /** The nearest heading, without its number. */
  under: string | null;
  /** The highest heading below the title of the document. */
  chapter: string | null;
  section: SectionKind;
  /** The first row of the table that a row is in. */
  head: string[] | null;
};

const word = (words: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, 'iu');

const contents = /^(?:table of )?contents$|^index$/i;
const about = word(
  'glossary|terms|definitions|abbreviations|acronyms|contacts?|team|participants|attendees|present|stakeholders|who is who|(?:version|document|revision) history|document control|references|bibliography|sign[- ]?off|approvals?|signatures?|next (?:time|meeting)',
);
const around = word(
  'background|introduction|about (?:us|this document)|summary|overview|purpose|goals?|objectives?|aims?|motivation|context|history|current(?: situation| state| process)?|today|as[- ]is|situation|what we (?:have|want to achieve)|problems?|assumptions?|risks?|worries|confidential(?:ity)?|legal|copyright|disclaimer|liability|terms and conditions|governing law|read this first|the people who|users|personas|budget|leftovers',
);
/*
 * A tender asks for software, and for much else: who may bid, how, how bids are judged, and when is
 * paid. Those words are also features elsewhere, such as "Payments", so they only count in a tender.
 */
const tender = new RegExp(
  word(
    'request for (?:proposals?|quotations?|tenders?)|rf[pqts]|tenders?|bidders?|invitation to (?:bid|tender)|terms of reference|expressions? of interest',
  ).source,
  'giu',
);
const bidding = word(
  'eligib(?:le|ility)|(?:pre-?)?qualifications?|submissions?|submitting|bids?|bidders?|bidding|tender(?:s|ers|ing)?|proposals?|quotations?|offers?|evaluation|scor(?:e|es|ing)|selection|award|shortlisting|instructions?|enquiries|inquiries|clarifications?|payments? (?:schedule|terms|milestones?|conditions)|(?:terms|schedule|conditions) of payment|commercials?|pric(?:e|es|ing)|fees?|budget|earnest money|emd|penalt(?:y|ies)|liquidated damages|indemnity|insurance|arbitration|force majeure|termination|disputes?|jurisdiction|conditions|annex(?:ure)?s?|undertaking|declarations?|key dates|important dates|schedule of dates|contact|procurement|solicitation|offerors?|proposers?|conflicts? of interest|non-?discrimination|equal (?:employment )?opportunit(?:y|ies)|disclosures?|contractual|contract (?:terms|conditions|requirements|award)|(?:general|special) (?:provisions|conditions)',
);
/** "Request for proposal: a booking app" is the title of all of it. */
const titleOfTender =
  /(?:request|call|invitation) (?:for|to)|(?<!\p{L})(?:rf[pqts]|tender)(?!\p{L})(?: document)?(?: for|$|[ :–-]+\p{Lu})/iu;
const isBidding = (heading: string) => bidding.test(heading) && !titleOfTender.test(heading);
const contract = word('vendors?|suppliers?|contractors?|consultants?|bidder.s');
/** What holds after the work, or for whoever does it. No issue comes from it, but nobody should miss it. */
const terms = word(
  'warrant(?:y|ies)|amc|(?:support|maintenance) (?:and|&) (?:support|maintenance)|service levels?|slas?|intellectual property|ipr?|ownership|non-disclosure|nda',
);
const later = word(
  "later (?:version|release|phase|on|stage)|comes? later|for later|not (?:part of (?:this|the first)|included|in scope|needed (?:yet|now|for the first)|(?:yet )?(?:in|for) (?:(?:the|this|our) (?:first|1st|initial|current) (?:version|release|phase|step|stage|round)|this (?:version|release|phase)))|out of scope|out-of-scope|exclusions?|excluded|future (?:version|release|work|phase)s?|(?:second|2nd|next) (?:version|release|phase)|(?:version|release|phase) (?:2|two)|v2|parked?|after (?:the )?(?:first (?:version|release|phase)|launch|go[- ]?live)|nice[- ]to[- ]haves?|leave (?:it|that|this|them) until|wish ?list|won[’']t have|postponed?|once the .{3,30} has proved itself",
);

/** Headings for the same that would say too little inside a sentence. */
const laterAlone =
  /^(?:later|ideas?|future|parked|not (?:now|yet)|left out|(?:for )?another time|what (?:we|it|this) (?:leave|(?:will not|won[’']t|don[’']t|doesn[’']t|do not|does not) (?:need|do|build|include|cover)).{0,30})$/i;
/** "Project brief, version 2" is a version of the document, not of what it asks for. */
const ofDocument =
  /(?<!\p{L})(?:brief|document|specifications?|specs?|requirements|proposal|draft|minutes|notes|plan|report)(?:\s+\p{L}+)?\s*[,:(–-]\s*(?:version|v)\.?\s*\d/iu;
/** Headings of what is asked for. */
export const demands = word(
  'requirements?|features?|functions?|functional(?:ity|ities)?|modules?|capabilit(?:y|ies)|scope of (?:work|services)|user stor(?:y|ies)|use cases?|deliverables?|must[- ]haves?',
);
/** "Current functionality" is how it is, not what is asked for. */
const nowadays = word('current(?:ly)?|today|existing|as[- ]is|present|old');
/** Whether it says that something is kept for another time. */
export const saysLater = (text: string) => later.test(text) && !ofDocument.test(text);

export const withoutNumber = (heading: string) =>
  heading
    .replace(
      /^(?:(?:section|chapter|part|appendix)\s+)?(?:\d{1,2}(?:\.\d{1,2})*|[A-Z])[.):]?\s+(?=\S)/i,
      (all) =>
        // "A new page" begins with a word, not with a letter that counts.
        /^a\s/i.test(all) && !/[.):]/.test(all) ? all : '',
    )
    .replace(/[\s:.]+$/, '')
    .trim();

function kindOf(headings: string[], inTender: boolean): SectionKind {
  // The nearest heading knows best, and one above it says more than nothing.
  for (const heading of [...headings].reverse()) {
    // Whatever stands above it: some documents have everything below their first heading.
    if (demands.test(heading) && !nowadays.test(heading) && !saysLater(heading)) {
      // "Requirements" below "Instructions to bidders" are those of a bid.
      return inTender && headings.some(isBidding) ? 'about' : 'work';
    }
    if (saysLater(heading) || laterAlone.test(heading)) return 'later';
    if (about.test(heading) || ofDocument.test(heading)) return 'about';
    if (inTender && isBidding(heading)) return 'about';
    if (inTender && terms.test(heading)) return 'terms';
    if (around.test(heading) || (inTender && contract.test(heading))) return 'around';
  }
  return 'work';
}

/** Lines of a table of contents: dots that lead to a number, or one after the other with a number. */
const leads = /(?:\.\s?){4,}\s*\S{0,6}\d+\S{0,4}(?:\s|$)|…\s*\d+\s*$/;
const endsInNumber = /\S\s+\d{1,3}$/;

/** Whether somebody looks for a company with it. One mention can be about anything. */
export const isTender = (blocks: Block[]) =>
  blocks.reduce(
    (sum, block) =>
      sum +
      ((block.kind === 'row' ? block.cells.join(' ') : block.text).match(tender)?.length ?? 0),
    0,
  ) >= 3;

export function place(blocks: Block[]): Placed[] {
  const inTender = isTender(blocks);
  const open: { level: number; text: string }[] = [];
  const titles = blocks.filter((block) => block.kind === 'heading').map((block) => block.level);
  // When there is one heading of the highest level, and it comes first, it is the title.
  const highest = Math.min(...titles);
  const hasTitle =
    titles[0] === highest && titles.filter((level) => level === highest).length === 1;
  const placed: Placed[] = [];
  let inContents = false;
  let head: string[] | null = null;
  for (const block of blocks) {
    if (block.kind === 'heading') {
      const text = withoutNumber(block.text);
      if (leads.test(block.text) || (inContents && endsInNumber.test(block.text))) continue;
      inContents = contents.test(text);
      while (open.length > 0 && open.at(-1)!.level >= block.level) open.pop();
      open.push({ level: block.level, text });
      continue;
    }
    const words = block.kind === 'row' ? block.cells.join(' ') : block.text;
    if (leads.test(words) || (inContents && endsInNumber.test(words))) continue;
    if (inContents) {
      if (words.length < 80) continue;
      // Text begins, below a heading that Kaj didn't see. Nothing after it may be skipped.
      inContents = false;
      open.pop();
    }
    if (block.kind === 'row') head = block.first ? block.cells : head;
    const below = open.filter(({ level }) => !(hasTitle && level === highest));
    placed.push({
      block,
      under: below.at(-1)?.text ?? null,
      chapter: below[0]?.text ?? null,
      section: kindOf(
        below.map(({ text }) => text),
        inTender,
      ),
      head: block.kind === 'row' ? head : null,
    });
  }
  return placed;
}
