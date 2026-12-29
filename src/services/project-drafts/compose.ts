import { numbersIn } from '../ai/text.js';
import { AppError, invalid } from '../errors.js';
import type { Document } from '../documents/reading.js';
import { place } from '../documents/sections.js';
import { findAsked, splitSentences, type Asked, type Source } from '../documents/sentences.js';
import { readTitles } from '../suggestions/alike.js';
import { checkTicket } from '../ticket-check/patterns.js';
import {
  inParts,
  prepareConflicts,
  prepareEpics,
  prepareTickets,
  source,
  type Prepared,
  type Written,
} from './asking.js';
import { descriptionOf } from './describe.js';
import { planSprints } from './sprints.js';
import { readTaskList } from './task-list.js';
import { epicName, plainTicket, type Drafted, type Raw } from './tickets.js';
import { readWords, type Told } from './words.js';

/*
 * Makes the draft of a project from what was read. Nothing here touches the database. ask() sends one
 * question to a model. Without it, everything is made by code.
 */

export type Ask = <T, R>(prepared: Prepared<T, R>) => Promise<R>;
export type Options = {
  sprintWeeks: number;
  startsOn: string;
  sprintPoints: number;
  sprints: boolean;
  workflow: boolean;
};
export type Progress = { done: number; of: number };

const mostTickets = 200;
const askedAtOnce = 4;

/** Works through them a few at a time, and gives the answers in order. */
async function inOrder<T, R>(all: T[], work: (one: T) => Promise<R>): Promise<R[]> {
  const answers: R[] = [];
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < all.length && !failed) {
      const at = next++;
      try {
        answers[at] = await work(all[at]!);
      } catch (error) {
        // The others would only cost money.
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(askedAtOnce, all.length) }, worker));
  return answers;
}

/** Where a sentence stands among all that were found. Two can have the same words. */
type Numbered = { one: Asked; at: number };

/** Titles that are the same but for a word or a letter. */
const sameTitle = 0.85;
/** Titles and what they say, together. Measured with real answers: see docs/phases/phase-15.md. */
const sameInAll = 0.42;

const keyOf = ({ document, text }: Source) => `${document} ${text}`;
/** The same words in two documents are two sources. */
const sameSource = (a: Source, b: Source) => a.document === b.document && a.text === b.text;
const saysAll = (raw: Raw) =>
  [raw.title, raw.doneWhen ?? '', ...raw.sources.map(({ text }) => text)].join('\n');

/** Every title, end and source, compared with those of the others. */
function likeness(raw: Raw[]) {
  const scores = [
    (one: Raw) => one.title,
    (one: Raw) => one.doneWhen ?? '',
    (one: Raw) => one.sources[0]!.text,
  ].map((of) => {
    const compare = readTitles(raw.map((one, index) => ({ title: of(one), index })));
    return raw.map(
      (one) => new Map(compare(of(one)).map(({ item, alike }) => [item.index, alike])),
    );
  });
  return (a: number, b: number) => {
    const [title, end, said] = scores.map((all) => all[a]!.get(b) ?? 0) as [number, number, number];
    return { title, all: (title + Math.max(end, said)) / 2 };
  };
}

/**
 * Joins tickets that say the same, which happens when two documents do. The first one stays, with the
 * sources of both. Those that contradict each other are kept apart, because someone has to choose.
 */
export function joinSame(raw: Raw[], apart: (a: Raw, b: Raw) => boolean = () => false): Raw[] {
  const like = likeness(raw);
  const gone = new Set<number>();
  const kept = raw.map((one) => ({ ...one }));
  for (const [i, a] of kept.entries()) {
    if (gone.has(i)) continue;
    for (const [j, b] of kept.entries()) {
      if (j <= i || gone.has(j) || a.why !== b.why) continue;
      const { title, all } = like(i, j);
      if (title < sameTitle && !(a.byAi && b.byAi && all >= sameInAll)) continue;
      // One sentence that became two tickets asks for two things.
      const shared = a.sources.some((x) => b.sources.some((y) => sameSource(x, y)));
      if ((shared && title < 0.95) || apart(raw[i]!, raw[j]!)) continue;
      const [ours, theirs] = [numbersIn(saysAll(raw[i]!)), numbersIn(saysAll(raw[j]!))];
      const more = [...theirs].filter((one) => !ours.has(one)).length;
      const fewer = [...ours].filter((one) => !theirs.has(one)).length;
      // "two hours" and "24 hours" are never the same, however alike the rest is.
      if (more > 0 && fewer > 0) continue;
      gone.add(j);
      a.sources = [...a.sources, ...b.sources].filter(
        (one, at, list) => list.findIndex((other) => sameSource(other, one)) === at,
      );
      if (a.doneWhen === null) a.doneWhen = b.doneWhen;
      else if (b.doneWhen !== null && b.doneWhen !== a.doneWhen) {
        a.notes = [a.notes, `Also: ${b.doneWhen}`].filter((part) => part !== '').join('\n');
      }
      if (b.points !== null) a.points = Math.max(a.points ?? 0, b.points);
    }
  }
  return kept.filter((_, index) => !gone.has(index));
}

/** What a model makes of the sentences. */
async function writeTickets(
  numbered: Numbered[],
  known: string[],
  ask: Ask,
  step: (more?: number) => void,
) {
  const asked = numbered.map(({ one }) => one);
  const parts = inParts(asked);
  // The names of epics, each part, and the comparison at the end.
  step(parts.length + 2);
  let epics: string[];
  try {
    epics = await ask(prepareEpics(asked, known));
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'ai_failed') throw error;
    // The headings are worse names, but they are names.
    const headings = asked.flatMap(({ chapter, under }) => epicName(chapter, under) ?? []);
    epics = [...new Set([...known, ...headings])].slice(0, 10);
  }
  step();
  const names = [...epics, ...known.filter((name) => !epics.some((one) => alike(one, name)))];
  const answers = await inOrder(parts, async (part) => {
    const written = await ask(prepareTickets(part, names));
    step();
    return written;
  });
  const tickets = answers.flatMap((one) => one.tickets);
  const apart = answers.flatMap((one) => one.apart);
  if (apart.length === 0) return tickets;
  // Once more by themselves. What nothing is made of then is told as left out.
  const again = inParts(apart);
  step(again.length);
  const second = await inOrder(again, async (part): Promise<Written> => {
    try {
      return await ask(prepareTickets(part, names));
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'ai_failed') throw error;
      return { tickets: [], apart: part };
    } finally {
      step();
    }
  });
  return [
    ...tickets,
    ...second.flatMap((one) => [
      ...one.tickets,
      ...one.apart.map((line) => plainTicket(source(line), epicName(line.under, line.chapter))),
    ]),
  ];
}
const alike = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export const dayInWords = (day: string, weekday = false) =>
  new Intl.DateTimeFormat('en-GB', {
    ...(weekday ? { weekday: 'long' } : {}),
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
    .format(new Date(`${day}T00:00:00Z`))
    .replace(',', '');

/** Whether the project can be ready in time is a question of code: the sprints have dates. */
function questionAboutDate(
  told: Told,
  sprints: Drafted['sprints'],
): Omit<Drafted['questions'][number], 'id'> | null {
  const last = sprints.at(-1);
  // Without sprints there is nothing to compare a date with.
  if (!last) return null;
  const end =
    sprints.length === 1
      ? ` The sprint ends on ${dayInWords(last.endsOn, true)}.`
      : ` The ${sprints.length} sprints end on ${dayInWords(last.endsOn, true)}.`;
  if (!told.deadline) {
    return {
      kind: 'no_date',
      question: 'When must it be ready?',
      detail: told.howLong
        ? `The documents say how long it may take, but give no date.${end}`
        : `Kaj found no date in the documents.${end}`,
      sources: told.howLong ? [told.howLong] : [],
      tickets: [],
    };
  }
  if (last.endsOn <= told.deadline.day) return null;
  return {
    kind: 'late',
    question: `Can it still be ready on ${dayInWords(told.deadline.day)}?`,
    detail: `That is the date in the documents.${end}`,
    sources: [told.deadline.source],
    tickets: [],
  };
}

export async function composeDraft(
  documents: Document[],
  options: Options,
  ask: Ask | null,
  onProgress: (progress: Progress) => void = () => undefined,
): Promise<Drafted> {
  const progress = { done: 0, of: 0 };
  const step = (more?: number) => {
    if (more === undefined) progress.done += 1;
    else progress.of += more;
    onProgress({ ...progress });
  };

  const lists = documents.map(readTaskList);
  const ready = lists.flatMap((list) => list ?? []);
  const found = documents.map((document, index) =>
    lists[index] ? null : findAsked(document, index),
  );
  const foreign = found.findIndex((one) => one !== null && !one.english);
  if (!ask && foreign >= 0) {
    throw invalid({
      files: `${documents[foreign]!.name} isn’t in English. Without AI, Kaj can only read English there, or a list of tasks in any language.`,
    });
  }
  const numbered = found.flatMap((one) => one?.asked ?? []).map((one, at) => ({ one, at }));
  const placed = documents.map((document, index) => ({ placed: place(document.blocks), index }));
  const told = readWords(placed, splitSentences);
  // How work is finished is for the workflow, not a ticket. Without a workflow it would be lost.
  const process = new Set(options.workflow ? told.workflow.map(({ source }) => source.text) : []);
  // The same for how long it may take, which is asked about when there are sprints.
  if (options.sprints && !told.deadline && told.howLong) process.add(told.howLong.text);
  const wanted = numbered.filter(({ one }) => !process.has(one.text));

  const known = [...new Set(ready.flatMap(({ epic }) => epic ?? []))];
  const byAi = ask !== null && wanted.length > 0;
  let written: Raw[];
  if (byAi) written = await writeTickets(wanted, known, ask, step);
  else {
    written = wanted.flatMap(({ one }) =>
      one.sure || one.later
        ? [plainTicket(source(one), epicName(one.under, one.chapter), one.later ? 'later' : null)]
        : [],
    );
  }

  // In the order of the documents, whoever wrote them.
  const order = new Map(wanted.map(({ one, at }) => [`${one.document} ${one.text}`, at]));
  const orderOf = (raw: Raw) =>
    Math.min(...raw.sources.map((one) => order.get(`${one.document} ${one.text}`) ?? 0));
  written = written
    .map((raw, at) => ({ raw, at, order: orderOf(raw) }))
    .sort((a, b) => a.order - b.order || a.at - b.at)
    .map(({ raw }) => raw);
  const first = (raw: Raw) => raw.sources[0]!.document;
  const each = [...ready, ...written].sort((a, b) => first(a) - first(b));
  const used = new Set(each.flatMap((raw) => raw.sources.map(({ text }) => text)));
  const unused = wanted.map(({ one }) => one).filter((one) => !used.has(one.text));
  const rest = found.flatMap((one) => one?.rest ?? []).filter((one) => !used.has(one.text));
  // Before joining, or two rules that contradict each other would become one.
  const { conflicts, compared } = await compare(
    each.filter(({ why }) => why === null).flatMap(({ sources }) => sources),
    unused.filter(({ later, likely }) => likely && !later).map(source),
    byAi ? ask : null,
  );
  if (byAi) step();
  // Two lines of one document were written down apart, because they are two things. Unless it is the
  // same line twice.
  const lines = new Set(
    numbered.filter(({ one }) => one.line !== null).map(({ one }) => keyOf(source(one))),
  );
  const isLine = (raw: Raw) => raw.sources.every((one) => lines.has(keyOf(one)));
  const twoLines = (a: Raw, b: Raw) =>
    first(a) === first(b) && a.sources[0]!.text !== b.sources[0]!.text && isLine(a) && isLine(b);
  const all = joinSame(
    each,
    (a, b) =>
      twoLines(a, b) ||
      conflicts.some(({ sources: [x, y] }) => {
        const has = (raw: Raw, text: string) => raw.sources.some((one) => one.text === text);
        return (has(a, x.text) && has(b, y.text)) || (has(a, y.text) && has(b, x.text));
      }),
  );

  const inside = all.filter(({ why }) => why === null);
  // Everything that may ask for something is in a ticket, in a question or here, so that the person
  // sees what became of it.
  const shown = new Set(conflicts.flatMap(({ sources }) => sources.map(({ text }) => text)));
  if (told.deadline) shown.add(told.deadline.source.text);
  for (const text of process) shown.add(text);
  const { lines: toShow, setAside } = tellRest(
    [...unused, ...rest].filter(({ text }) => !shown.has(text)),
  );
  const nothingMade = toShow
    // Those that surely ask for something come first, and then those that are likely to.
    .sort((a, b) => Number(b.sure) - Number(a.sure) || Number(b.likely) - Number(a.likely))
    .map((one) =>
      plainTicket(source(one), null, one.later ? 'later' : byAi ? 'no_work' : 'not_sure'),
    );
  const outside: Raw[] = [
    ...all.filter(({ why }) => why !== null),
    ...inside.slice(mostTickets).map((raw) => ({ ...raw, why: 'too_many' as const })),
    ...nothingMade,
  ];
  if (inside.length + outside.filter(({ why }) => why !== 'not_sure').length === 0) {
    throw invalid({
      files:
        'Kaj found nothing in these documents that asks for work. Choose others, or create the project empty.',
    });
  }
  const tickets = inside
    .slice(0, mostTickets)
    .map((raw, index) => ({ ...raw, id: `t${index + 1}` }));

  const epics: Drafted['epics'] = [];
  const epicOf = (name: string | null) => {
    if (name === null) return null;
    let found = epics.find((epic) => alike(epic.name, name));
    if (!found) epics.push((found = { id: `e${epics.length + 1}`, name, notes: '' }));
    return found.id;
  };
  const { sprints, sprintOf } = options.sprints
    ? planSprints(tickets, options)
    : { sprints: [], sprintOf: new Map<string, string>() };
  const late = questionAboutDate(told, sprints);
  const questions: Drafted['questions'] = [
    ...conflicts.flatMap(({ question, sources }) => {
      const about = tickets
        .filter((one) => one.sources.some(({ text }) => sources.some((s) => s.text === text)))
        .map(({ id }) => id);
      const detail = 'The documents say two things.';
      return about.length > 0
        ? [{ kind: 'conflict' as const, question, detail, sources, tickets: about }]
        : [];
    }),
    ...(late ? [late] : []),
  ].map((one, index) => ({ id: `q${index + 1}`, ...one }));

  const about = documents.map(({ name, pages, empty }) => ({ name, pages, withoutText: empty }));
  const finish = (raw: Raw, id: string, sprint: string | null) => {
    const { why: _why, epic, ...rest } = raw;
    const base = { ...rest, id, epic: epicOf(epic), sprint };
    const description = descriptionOf(base, { documents: about, questions });
    const findings = checkTicket({ type: raw.type, title: raw.title, description }) ?? [];
    return { ...base, findings: findings.map(({ title }) => title) };
  };
  return {
    byAi,
    compared,
    documents: about,
    tickets: tickets.map((raw) => finish(raw, raw.id, sprintOf.get(raw.id) ?? null)),
    leftOut: outside.map((raw, index) => ({
      ...finish(raw, `l${index + 1}`, null),
      why: raw.why!,
    })),
    setAside,
    epics,
    sprints,
    questions,
    deadline: told.deadline,
    workflow: options.workflow ? told.workflow : [],
  };
}

/** More lines than this below one heading are a table of examples, and nobody would read them. */
const mostLines = 12;
/**
 * What nothing was made of: the lines to show, and where the other sentences stand. Together they are
 * everything, so nothing disappears without a word.
 */
export function tellRest(unused: Asked[]) {
  const groups = new Map<string, Asked[]>();
  for (const one of unused) {
    if (one.intro) continue;
    const key = JSON.stringify([one.document, one.under]);
    groups.set(key, [...(groups.get(key) ?? []), one]);
  }
  const lines: Asked[] = [];
  const setAside: Drafted['setAside'] = [];
  for (const group of groups.values()) {
    const weak = group.filter((one) => one.told && !one.likely && !one.later);
    const isLine = (one: Asked) => one.told && (!weak.includes(one) || weak.length <= mostLines);
    lines.push(...group.filter(isLine));
    const others = group.filter((one) => !isLine(one));
    if (others.length === 0) continue;
    const { document, under } = others[0]!;
    const pages = others.flatMap(({ page }) => page ?? []);
    setAside.push({
      document,
      page: pages.length > 0 ? Math.min(...pages) : null,
      under,
      sentences: others.length,
    });
  }
  setAside.sort((a, b) => a.document - b.document || (a.page ?? 0) - (b.page ?? 0));
  return { lines, setAside };
}

type Clash = { question: string; sources: [Source, Source] };

/**
 * Statements that can't both be true: of two tickets, or of a ticket and a sentence that nothing was
 * made of. Without an answer the draft is still good, and says so.
 */
async function compare(
  inTickets: Source[],
  unused: Source[],
  ask: Ask | null,
): Promise<{ conflicts: Clash[]; compared: boolean }> {
  if (!ask) return { conflicts: [], compared: false };
  const once = (all: Source[]) =>
    all.filter((one, at) => all.findIndex(({ text }) => text === one.text) === at);
  const first = once(inTickets);
  const statements = [...first, ...once(unused)];
  const prepared = prepareConflicts(
    statements.map(({ text }) => text),
    first.length,
  );
  if (prepared.pairs === 0) return { conflicts: [], compared: true };
  try {
    const found = await ask(prepared);
    return {
      compared: true,
      conflicts: found.map(({ question, a, b }) => ({
        question,
        sources: [statements[a]!, statements[b]!],
      })),
    };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { conflicts: [], compared: false };
  }
}
