import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { madeUp } from '../src/services/ai/text.js';
import { readDocument, type Document } from '../src/services/documents/reading.js';
import type { Block } from '../src/services/documents/read/shape.js';
import { place, withoutNumber } from '../src/services/documents/sections.js';
import { findAsked, splitSentences, type Asked } from '../src/services/documents/sentences.js';
import { composeDraft, joinSame } from '../src/services/project-drafts/compose.js';
import { betterPair, pairsOf } from '../src/services/project-drafts/asking.js';
import { planSprints } from '../src/services/project-drafts/sprints.js';
import { readTaskList } from '../src/services/project-drafts/task-list.js';
import type { Raw } from '../src/services/project-drafts/tickets.js';
import { deadlineIn, workflowIn } from '../src/services/project-drafts/words.js';

type Key = {
  requirements: { id: string; document: string; text: string }[];
  contradictions: { between: [string, string]; about: string }[];
  later: { document: string; text: string }[];
  process?: { text: string };
  injected?: { text: string };
};
const folder = 'tests/fixtures/documents';
const load = async (set: string, name: string) =>
  readDocument(name, new Uint8Array(await readFile(`${folder}/${set}/${name}`)));
const keyOf = async (set: string) =>
  JSON.parse(await readFile(`${folder}/${set}/key.json`, 'utf8')) as Key;

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’']/g, '')
    .match(/[\p{L}\p{N}]+/gu) ?? [];
/** Whether a sentence says what the key says. Rows of tables get the names of their columns. */
const says = (one: { text: string }, wanted: string) => {
  const mine = new Set(words(one.text));
  const theirs = words(wanted);
  return theirs.filter((word) => mine.has(word)).length >= theirs.length * 0.85;
};
const count = (set: Asked[], key: Key['requirements']) => ({
  missed: key.filter(({ text }) => !set.some((one) => !one.later && says(one, text))),
});

/*
 * Both sets of documents, and the keys that say what is asked for in them, were written by someone who
 * didn't know how Kaj looks for it. The patterns were improved with the first set. The second was only
 * looked at afterwards: 39 of its 46 were found at first, and 44 now.
 */
describe('finding what documents ask for', () => {
  let clinic: Document[];
  let key: Key;
  beforeAll(async () => {
    clinic = await Promise.all(
      ['Clinic booking brief.pdf', 'Appointment rules.docx', 'Kickoff notes.md'].map((name) =>
        load('clinic', name),
      ),
    );
    key = await keyOf('clinic');
  });

  it('reads the 14 pages of the brief as a person does', () => {
    const [brief, rules, notes] = clinic;
    expect(brief).toMatchObject({ pages: 14, paged: true, empty: [] });
    expect(rules).toMatchObject({ paged: true });
    expect(notes).toMatchObject({ paged: false });
    // Nothing of the running header, the footer and the numbers of the pages is left.
    const texts = brief!.blocks.map((one) => (one.kind === 'row' ? one.cells.join(' ') : one.text));
    expect(texts.filter((text) => /^Page \d|^Clinic booking brief$/.test(text))).toHaveLength(1);
    // The table of contents isn't part of any section.
    expect(
      place(brief!.blocks).filter(({ block }) => JSON.stringify(block).includes('.....')),
    ).toEqual([]);
  });

  it('loses none of the 61 requirements, and sends less than half of the text', () => {
    const names = ['brief', 'rules', 'notes'];
    const found = clinic.map((document, index) => findAsked(document, index));
    found.forEach(({ asked }, index) => {
      const mine = key.requirements.filter(({ document }) => document === names[index]);
      expect(count(asked, mine).missed.map(({ id }) => id)).toEqual([]);
    });
    const all = found.reduce((sum, { letters }) => sum + letters.all, 0);
    const kept = found.reduce((sum, { letters }) => sum + letters.kept, 0);
    expect(kept / all).toBeLessThan(0.5);
  });

  it('knows what is kept for later, and drops words meant for a machine', () => {
    const asked = clinic.flatMap((document, index) => findAsked(document, index).asked);
    for (const { text } of key.later) {
      expect(
        asked.some((one) => one.later && says(one, text)),
        text,
      ).toBe(true);
    }
    expect(asked.some((one) => says(one, key.injected!.text))).toBe(false);
  });

  it('picks each planted contradiction for the model to look at', () => {
    const asked = clinic.flatMap((document, index) => findAsked(document, index).asked);
    // As in Kaj: only sentences that became a ticket are compared.
    const used = asked.filter((one) => key.requirements.some(({ text }) => says(one, text)));
    const pairs = pairsOf(used.map(({ text }) => text));
    expect(pairs.length).toBeLessThanOrEqual(60);
    for (const { between, about } of key.contradictions) {
      const [a, b] = between.map((text) => used.findIndex((one) => says(one, text)));
      const found = pairs.some((pair) => [pair.a, pair.b].sort().join() === [a, b].sort().join());
      expect(found, about).toBe(true);
    }
  });

  it('finds nearly all in documents that the patterns weren’t made for', async () => {
    const [spec, email, other] = [
      await load('builders', 'Requirements.md'),
      await load('builders', 'Yard email.txt'),
      await keyOf('builders'),
    ];
    const missed = [
      ...count(
        findAsked(spec, 0).asked,
        other.requirements.filter(({ document }) => document === 'spec'),
      ).missed,
      ...count(
        findAsked(email, 1).asked,
        other.requirements.filter(({ document }) => document === 'email'),
      ).missed,
    ];
    expect(other.requirements).toHaveLength(46);
    expect(missed.length).toBeLessThanOrEqual(2);
  });

  it('keeps all of a document in another language, and lets the model choose', () => {
    const blocks: Block[] = [
      { kind: 'heading', level: 1, text: 'বুকিং', page: 1 },
      { kind: 'text', text: 'রোগী অনলাইনে বুক করতে পারবে। ক্লিনিকটি ২০০৯ সালে খোলা হয়।', page: 1 },
    ];
    expect(findAsked({ blocks }, 0).asked.map(({ text }) => text)).toEqual([
      'রোগী অনলাইনে বুক করতে পারবে।',
      'ক্লিনিকটি ২০০৯ সালে খোলা হয়।',
    ]);
  });

  it('doesn’t end a sentence after a short form', () => {
    expect(splitSentences('Dr. Haque sees patients, e.g. children. They wait.')).toEqual([
      'Dr. Haque sees patients, e.g. children.',
      'They wait.',
    ]);
    expect(withoutNumber('4.2 Reminders:')).toBe('Reminders');
    expect(withoutNumber('A new page')).toBe('A new page');
  });
});

const markdown = (text: string) => readDocument('Tasks.md', new Uint8Array(Buffer.from(text)));
const options = {
  sprintWeeks: 2,
  startsOn: '2027-01-04',
  sprintPoints: 10,
  sprints: true,
  workflow: true,
};
const neverAsked = () => Promise.reject(new Error('A model was asked'));

describe('a document that is a list of tasks', () => {
  const backlog = [
    '# Clinic backlog',
    'What we agreed on Monday.',
    '## Booking',
    '- [ ] Patients book a visit online (5)',
    '  - shows free times only',
    '  - sends an SMS',
    '- [ ] Bug: the calendar shows the wrong day (2 points)',
    '- [x] Choose a name',
    '## Sprint 2',
    '- As a doctor, I can mark my days off',
    '## Later',
    '- Pay online',
  ].join('\n');

  it('becomes a draft without a model', async () => {
    const draft = await composeDraft([await markdown(backlog)], options, neverAsked);
    expect(draft.byAi).toBe(false);
    expect(draft.epics.map(({ name }) => name)).toEqual(['Booking']);
    expect(
      draft.tickets.map(({ type, title, points, epic, notes }) => [
        type,
        title,
        points,
        epic,
        notes,
      ]),
    ).toEqual([
      ['task', 'Patients book a visit online', 5, 'e1', '- shows free times only\n- sends an SMS'],
      ['bug', 'The calendar shows the wrong day', 2, 'e1', ''],
      ['story', 'As a doctor, I can mark my days off', null, null, ''],
    ]);
    expect(draft.leftOut.map(({ title, why }) => [title, why])).toEqual([
      ['Choose a name', 'done'],
      ['Pay online', 'later'],
    ]);
  });

  it('can be a table', async () => {
    const table = [
      '| Epic | Story | Points | Type | Acceptance criteria |',
      '|---|---|---|---|---|',
      '| Booking | Book a visit | 5 | Story | A patient gets a number |',
      '| Booking | Cancel a visit | 3 | Story | |',
      '| Calendar | Wrong day is shown | 1 | Bug | The right day is shown |',
    ].join('\n');
    const draft = await composeDraft([await markdown(table)], options, neverAsked);
    expect(draft.epics.map(({ name }) => name)).toEqual(['Booking', 'Calendar']);
    expect(draft.tickets.map((one) => [one.type, one.title, one.points, one.doneWhen])).toEqual([
      ['story', 'Book a visit', 5, 'A patient gets a number'],
      ['story', 'Cancel a visit', 3, null],
      ['bug', 'Wrong day is shown', 1, 'The right day is shown'],
    ]);
  });

  it('isn’t made of a text that only has lists in it', async () => {
    for (const [set, name] of [
      ['clinic', 'Clinic booking brief.pdf'],
      ['clinic', 'Appointment rules.docx'],
      ['clinic', 'Kickoff notes.md'],
      ['builders', 'Requirements.md'],
      ['builders', 'Yard email.txt'],
    ] as const) {
      expect(readTaskList(await load(set, name), 0), name).toBeNull();
    }
  });
});

describe('joining tickets that say the same', () => {
  const ticket = (title: string, doneWhen: string, text = doneWhen, fields: object = {}): Raw => ({
    type: 'story',
    title,
    notes: '',
    doneWhen,
    points: 2,
    sources: [{ document: 0, page: 1, under: null, text }],
    byAi: true,
    epic: null,
    why: null,
    ...fields,
  });
  const print = ticket(
    'Print day list for each doctor',
    'The day list of every doctor can be printed.',
  );
  const printToo = ticket(
    'Print each doctor’s day list at the front desk',
    'The front desk can print the day list of each doctor.',
    undefined,
    { points: 5 },
  );

  it('keeps the first, with the sources and the ends of both', () => {
    const [one, ...others] = joinSame([print, printToo]);
    expect(others).toEqual([]);
    expect(one).toMatchObject({
      title: print.title,
      points: 5,
      notes: 'Also: The front desk can print the day list of each doctor.',
    });
    expect(one!.sources).toHaveLength(2);
  });

  it('joins the same sentence of two documents, and names both', () => {
    const again = { ...print, sources: [{ ...print.sources[0]!, document: 1, page: 4 }] };
    const [one, ...others] = joinSame([print, again]);
    expect(others).toEqual([]);
    expect(one!.sources.map(({ document, page }) => [document, page])).toEqual([
      [0, 1],
      [1, 4],
    ]);
  });

  it('never joins different numbers, however alike the rest is', () => {
    const early = ticket('Cancel a visit online', 'A patient can cancel online two hours before.');
    const late = ticket('Cancel a visit online', 'A patient can cancel online 24 hours before.');
    expect(joinSame([early, late])).toHaveLength(2);
    const same = ticket('Cancel a visit online', 'A patient can cancel online 2 hours before.');
    expect(joinSame([early, same])).toHaveLength(1);
  });

  it('never joins two that contradict each other, or that one sentence asks for', () => {
    expect(joinSame([print, printToo], () => true)).toHaveLength(2);
    const text = 'Print the day list of each doctor and of each room.';
    const [a, b] = [print, printToo].map((one) => ticket(one.title, one.doneWhen!, text));
    expect(joinSame([a!, b!])).toHaveLength(2);
  });

  it('leaves the titles that a person wrote alone unless they are the same', () => {
    const own = [print, printToo].map((one) => ({ ...one, byAi: false }));
    expect(joinSame(own)).toHaveLength(2);
    expect(
      joinSame(
        [own[0]!, own[0]!].map((one, n) => ({
          ...one,
          sources: [{ ...one.sources[0]!, text: n === 0 ? 'In the brief' : 'In the notes' }],
          doneWhen: null,
        })),
      ),
    ).toHaveLength(1);
  });
});

describe('the quotes beside a question', () => {
  const texts = [
    'Patients can put themselves on the waiting list for a day.',
    'A free place is offered to the person at the top of the list.',
    'Everybody on the waiting list gets an SMS, and the first to answer gets the place.',
    'A backup is made every night.',
  ];
  const pairs = [
    { a: 0, b: 2 },
    { a: 1, b: 2 },
    { a: 0, b: 3 },
  ];
  const better = (question: string, found: { a: number; b: number }) =>
    betterPair(question, found, pairs, (n) => texts[n]!);

  it('are those that the question is about, not the ones beside them', () => {
    const question = 'Who gets a free place: the top of the list or the first to answer?';
    expect(better(question, { a: 0, b: 2 })).toEqual({ a: 1, b: 2 });
    expect(better(question, { a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
  });

  it('stay as the model named them when others are no better', () => {
    expect(better('Can patients put themselves on it?', { a: 0, b: 2 })).toEqual({ a: 0, b: 2 });
    expect(better('What now?', { a: 0, b: 3 })).toEqual({ a: 0, b: 3 });
  });
});

describe('what a model may say', () => {
  it('can write a number as the document does or in digits, but not another one', () => {
    const about = 'A patient can cancel until two hours before. After 24 hours it is too late.';
    expect(madeUp('How late can a patient cancel, 2 or 24 hours before?', about)).toEqual([]);
    expect(madeUp('Is it 48 hours?', about)).toEqual(['48']);
  });
});

describe('planning sprints', () => {
  const tickets = (...points: (number | null)[]) =>
    points.map((size, index) => ({ id: `t${index + 1}`, points: size }));

  it('never puts more into a sprint than its points, and keeps the order', () => {
    const sizes = [5, 3, 3, 8, 2, null, 1, 10, 4, 6, 3];
    const { sprints, sprintOf } = planSprints(tickets(...sizes), options);
    const numbers = sizes.map((_, index) => Number(sprintOf.get(`t${index + 1}`)!.slice(1)));
    expect([...numbers].sort((a, b) => a - b)).toEqual(numbers);
    for (const { id } of sprints) {
      const sum = sizes.reduce<number>(
        (all, size, index) => all + (sprintOf.get(`t${index + 1}`) === id ? (size ?? 3) : 0),
        0,
      );
      expect(sum).toBeLessThanOrEqual(10);
    }
  });

  it('gives each sprint its days, one after the other', () => {
    const { sprints } = planSprints(tickets(8, 8, 8), options);
    expect(sprints.map(({ name, startsOn, endsOn }) => [name, startsOn, endsOn])).toEqual([
      ['Sprint 1', '2027-01-04', '2027-01-17'],
      ['Sprint 2', '2027-01-18', '2027-01-31'],
      ['Sprint 3', '2027-02-01', '2027-02-14'],
    ]);
  });

  it('leaves what is too large, and what comes after half a year, in the backlog', () => {
    const { sprintOf } = planSprints(tickets(3, 13, 3), options);
    expect([...sprintOf]).toEqual([
      ['t1', 's1'],
      ['t3', 's1'],
    ]);
    const many = planSprints(tickets(...Array.from({ length: 20 }, () => 8)), options);
    expect(many.sprints).toHaveLength(13);
    expect(many.sprintOf.has('t13')).toBe(true);
    expect(many.sprintOf.has('t14')).toBe(false);
  });
});

describe('what documents say about finishing', () => {
  it.each([
    ['Only project managers move work to Done.', ['managers_finish']],
    ['Developers never close their own tickets.', ['managers_finish']],
    ['All subtasks must be finished before a task is closed.', ['subtasks_first']],
    ['A ticket is done only when it was reviewed.', ['review_first']],
    ['Patients can close the page when they are finished.', []],
    ['The team finishes the work in March.', []],
  ])('reads “%s”', (text, wanted) => {
    expect(workflowIn(text)).toEqual(wanted);
  });

  it.each([
    ['The first version must be ready by 1 March 2027.', '2027-03-01'],
    ['Go-live is on March 1st, 2027.', '2027-03-01'],
    ['Deadline: 2027-03-01', '2027-03-01'],
    ['It is to be in daily use by Monday 6 September 2027.', '2027-09-06'],
    ['We must be ready by 31 February 2027.', null],
    ['The clinic was founded on 1 March 2009.', null],
    ['It must be ready soon.', null],
  ])('finds the date in “%s”', (text, day) => {
    expect(deadlineIn(text)).toBe(day);
  });
});
