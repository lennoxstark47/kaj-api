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
  const parts = [
    ticket.notes,
    ticket.doneWhen && `Done when: ${ticket.doneWhen}`,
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
