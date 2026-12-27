/*
 * The models Kaj may ask, and what it pays at most. Chosen in docs/11-ai.md. The exact version is
 * written down, or answers could change without anyone changing Kaj. Every model here can answer
 * without reasoning first, and has providers that keep nothing within these prices.
 */

/** Dollars for a million tokens. A provider that asks more is never used. */
export const mostPrice = { in: 0.1, out: 0.4 };

export type Model = {
  id: string;
  name: string;
  /** What the public list asked when it was chosen, in dollars for a million tokens. */
  price: { in: number; out: number };
};

/** One of each maker. ask.ts tells them apart by that. */
export const models: readonly Model[] = [
  {
    id: 'deepseek/deepseek-v4.1-flash-1214',
    name: 'DeepSeek V4.1 Flash',
    price: { in: 0.02, out: 0.1 },
  },
  { id: 'qwen/qwen4-35b-a3b', name: 'Qwen4 35B', price: { in: 0.02, out: 0.15 } },
  {
    id: 'google/gemma-4-26b-a4b-it',
    name: 'Gemma 4 26B',
    price: { in: 0.05625, out: 0.16875 },
  },
];

export type JobName =
  | 'write'
  | 'split'
  | 'translate'
  | 'catch-up'
  | 'draft-epics'
  | 'draft-tickets'
  | 'draft-conflicts';
/** The first choice, and the one that is asked if it fails. By different makers, so both rarely fail together. */
export type Pair = { first: string; second: string };

const usual: Pair = { first: 'deepseek/deepseek-v4.1-flash-1214', second: 'qwen/qwen4-35b-a3b' };
/** Found all four planted contradictions in 15 of 15 tries, and the usual first one in none. */
const comparing: Pair = { first: usual.second, second: usual.first };
/** Each job has its own, so that no feature depends on one company. */
export const chosen: Record<JobName, Pair> = {
  write: usual,
  split: usual,
  translate: usual,
  'catch-up': usual,
  'draft-epics': usual,
  'draft-tickets': usual,
  'draft-conflicts': comparing,
};

export const isModel = (id: string) => models.some((model) => model.id === id);

/** What a workspace chose in place of Kaj's choice. */
export type OwnChoice = { first?: string | undefined; second?: string | undefined };

export function pairFor(job: JobName, own: OwnChoice): Pair {
  const known = (id: string | undefined) => (id !== undefined && isModel(id) ? id : undefined);
  const first = known(own.first) ?? chosen[job].first;
  const second = known(own.second) ?? chosen[job].second;
  // Asking the same one again would not help.
  return first === second
    ? { first, second: [chosen[job].first, chosen[job].second].find((id) => id !== first)! }
    : { first, second };
}
