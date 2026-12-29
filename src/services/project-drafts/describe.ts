import { numbersIn } from '../ai/text.js';
import type { Drafted, Ticket } from './tickets.js';

export const documentName = (name: string) => name.replace(/\.[a-z0-9]{1,8}$/i, '');

/** "Clinic booking brief, p. 5", or the heading when the file has no pages of its own. */
export function whereFrom(
  { document, page, under }: Ticket['sources'][number],
  documents: Drafted['documents'],
) {
  const name = documentName(documents[document]?.name ?? '');
  if (page !== null) return `${name}, p. ${page}`;
  return under ? `${name}, ${under}` : name;
}

/**
 * Whether an answer says another number than this text, about something that the documents give two
 * numbers for. "48 hours before" is against the answer "24 hours", and "3 bikes" is against neither.
 */
export function isAgainst(
  text: string,
  { sources }: Pick<Drafted['questions'][number], 'sources'>,
  answer: string,
) {
  const each = sources.map((one) => numbersIn(one.text));
  const disputed = new Set(
    each.flatMap((all) => [...all].filter((number) => !each.every((other) => other.has(number)))),
  );
  const [said, mine] = [answer, text].map((of) =>
    [...numbersIn(of)].filter((number) => disputed.has(number)),
  ) as [string[], string[]];
  return said.length > 0 && mine.length > 0 && !mine.some((number) => said.includes(number));
}

type Answers = Record<string, string>;
const mostText = 40_000;

/**
 * The description that an issue gets: what is known, when it is done, what was decided or is still
 * open, and the sentences that it comes from, so that nobody needs the documents to check it.
 */
export function descriptionOf(
  ticket: Pick<Ticket, 'id' | 'notes' | 'doneWhen' | 'sources'>,
  { documents, questions }: Pick<Drafted, 'documents' | 'questions'>,
  answers: Answers = {},
  dismissed: string[] = [],
) {
  const about = questions.filter(
    ({ id, tickets }) => tickets.includes(ticket.id) && !dismissed.includes(id),
  );
  const { doneWhen } = ticket;
  // The sentence that it was made of still stands below, but it no longer holds.
  const overruled =
    doneWhen !== null &&
    about.some((one) => answers[one.id] && isAgainst(doneWhen, one, answers[one.id]!));
  const parts = [
    ticket.notes,
    doneWhen && !overruled && `Done when: ${doneWhen}`,
    ...about.map(({ id, question }) =>
      answers[id] ? `Decided: ${question} ${answers[id]}` : `Still open: ${question}`,
    ),
    `From the documents:\n${ticket.sources
      .map((source) => `- “${source.text}” (${whereFrom(source, documents)})`)
      .join('\n')}`,
  ];
  return parts
    .filter((part) => part)
    .join('\n\n')
    .slice(0, mostText);
}
