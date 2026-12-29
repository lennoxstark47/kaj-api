import type { z } from 'zod';
import type { draftedProject } from '../../contract/index.js';
import type { Source } from '../documents/sentences.js';
import { asTitle } from '../ticket-check/patterns.js';

export type Drafted = z.infer<typeof draftedProject>;
export type Ticket = Drafted['tickets'][number];
export type LeftOut = Drafted['leftOut'][number];
export type Points = 1 | 2 | 3 | 5 | 8;

/** A ticket before it has a place: its epic by name, and nothing about sprints. */
export type Raw = Pick<
  Ticket,
  'type' | 'title' | 'notes' | 'doneWhen' | 'points' | 'sources' | 'byAi'
> & {
  epic: string | null;
  why: LeftOut['why'] | null;
};

/** Headings that say how a list is kept, not what it is about. They make no epic. */
const general =
  /^(?:(?:sprint|phase|iteration|milestone|week|release|version|part|step) ?\d*|to[- ]?dos?|(?:product )?backlog|tasks?|tickets?|issues?|in progress|doing|done|later|ideas?|features?|(?:(?:non[- ]?)?functional |business |user |system |other |general )?requirements?|(?:must|should|could|nice to|won[’']t)[- ]have|(?:user )?stor(?:y|ies)|bugs?|others?|misc(?:ellaneous)?|general|scope|in scope|what we need|needs|wishes|notes|decisions|action items|actions|next steps|details?|description)$/i;

export function epicName(...headings: (string | null)[]) {
  const found = headings.find((heading) => heading && !general.test(heading) && heading !== '');
  return found ? found.slice(0, 80) : null;
}

const longestTitle = 100;
/** A sentence as a title, for when no model wrote one. The whole sentence stays in the ticket. */
export function titleFrom(text: string) {
  const title = asTitle(text);
  if (title.length <= longestTitle) return title;
  const cut = title.slice(0, longestTitle);
  return `${cut.slice(0, Math.max(40, cut.lastIndexOf(' '))).replace(/[\s,;:–-]+$/, '')}…`;
}

export const typeOf = (text: string): Ticket['type'] =>
  /^(?:fix|repair|bug)(?!\p{L})/iu.test(text)
    ? 'bug'
    : /^as an? .{1,80}?,? i (?:want|can|need|would)/i.test(text)
      ? 'story'
      : 'task';

/** A ticket made of one sentence, without a model. */
export const plainTicket = (source: Source, epic: string | null, why: Raw['why'] = null): Raw => ({
  type: typeOf(source.text),
  title: titleFrom(source.text),
  notes: '',
  doneWhen: null,
  points: null,
  sources: [source],
  byAi: false,
  epic,
  why,
});
