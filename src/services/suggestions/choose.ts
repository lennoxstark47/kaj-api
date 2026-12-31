import { storyPoints } from '../../contract/index.js';
import type { FixReason } from './fixes.js';

/*
 * Who could take an issue, and why, from the finished ones like it. Everything here is counted, and
 * the sentences are put together from the counts. Nobody gets a number of their own, and there is
 * never a list of everyone.
 */

export type Finished = {
  key: string;
  assigneeId: string | null;
  /** How alike the titles are, with type, epic and labels. Only to break a tie. */
  alike: number;
  fixes: FixReason[];
  /** Its results came from pull requests, so "merged" is the right word. */
  merged: boolean;
  /** Empty when nothing was logged, or when this person may not see it. */
  minutes: number | null;
  estimateMinutes: number | null;
  points: number | null;
};
export type Candidate = { id: string; name: string; openPoints: number };
export type Suggested = Candidate & {
  issues: string[];
  reason: string;
  short: string;
};

/** Under this many finished ones alike, Kaj says that there is little to go on. */
export const enough = 3;
const mostOthers = 2;
/** Time against the estimate that is this near counts as the same. */
const near = 0.25;

/** Such as "3 h 30 min", rounded as people would say it. */
export function sayTime(minutes: number) {
  const step = minutes >= 60 ? 15 : 5;
  const rounded = Math.max(step, Math.round(minutes / step) * step);
  const [hours, rest] = [Math.floor(rounded / 60), rounded % 60];
  return [hours > 0 ? `${hours} h` : '', rest > 0 ? `${rest} min` : ''].filter(Boolean).join(' ');
}

export function sayTries(fixes: number) {
  if (fixes === 0) return 'First try';
  if (fixes === 1) return 'Fixed once';
  return fixes === 2 ? 'Fixed twice' : `Fixed ${fixes} times`;
}

/** Only when every one of them has time on it, or "each" would not be true. */
function timeEach(own: Finished[]) {
  const known = own.flatMap((issue) => issue.minutes ?? []);
  if (known.length < own.length) return null;
  return sayTime(known.reduce((total, minutes) => total + minutes, 0) / own.length);
}

function because(fixes: FixReason[]) {
  const [first] = fixes;
  if (!first || fixes.some((reason) => reason !== first)) return '';
  const several = fixes.length > 1;
  if (first === 'tests') return `, because the tests found ${several ? 'mistakes' : 'a mistake'}`;
  if (first === 'review') return ', because a reviewer wanted changes';
  return ', because it was moved back';
}

const firstTries = (own: Finished[]) => own.filter((issue) => issue.fixes.length === 0).length;

/** Such as "Finished 3 issues like this one. All were merged on the first try, in about 4 h each." */
function sayReason(own: Finished[], all: number) {
  const [only] = own;
  const time = timeEach(own);
  if (own.length === 1) {
    const start =
      all === 1 ? 'Finished the only issue like this one.' : 'Finished 1 issue like this one.';
    const { fixes, merged } = only!;
    if (fixes.length === 0) {
      return `${start} It was ${merged ? 'merged' : 'done'} on the first try${time ? `, in ${time}` : ''}.`;
    }
    const again = fixes.length === 1 ? 'a second try' : `${fixes.length + 1} tries`;
    return `${start} It needed ${again}${because(fixes)}.`;
  }
  const right = firstTries(own);
  const start = `Finished ${own.length} issues like this one.`;
  const ended = own.every((issue) => issue.merged) ? 'merged' : 'done';
  if (right === own.length) {
    const every = own.length === 2 ? 'Both' : 'All';
    return `${start} ${every} were ${ended} on the first try${time ? `, in about ${time} each` : ''}.`;
  }
  const took = time ? ` They took about ${time} each.` : '';
  if (right === 0) return `${start} Each needed another try.${took}`;
  return `${start} ${right} ${right === 1 ? 'was' : 'were'} ${ended} on the first try.${took}`;
}

/** The same in one line, such as "3 like it, 2 on the first try, 4 h each". */
function sayShort(own: Finished[]) {
  const time = timeEach(own);
  const right = firstTries(own);
  const parts = [`${own.length} like it`];
  if (own.length === 1) {
    parts.push(sayTries(own[0]!.fixes.length).toLowerCase());
    if (time) parts.push(time);
    return parts.join(', ');
  }
  if (right === own.length) parts.push(`${right === 2 ? 'both' : 'all'} on the first try`);
  else parts.push(right === 0 ? 'each needed another try' : `${right} on the first try`);
  if (time) parts.push(`${time} each`);
  return parts.join(', ');
}

/** Time against the estimate, over the ones that have both. */
function pace(own: Finished[]) {
  const known = own.filter((issue) => issue.minutes !== null && issue.estimateMinutes !== null);
  if (known.length === 0) return null;
  const sum = (of: (issue: Finished) => number) =>
    known.reduce((total, issue) => total + of(issue), 0);
  return sum((issue) => issue.minutes!) / sum((issue) => issue.estimateMinutes!);
}

const most = <T>(items: T[], of: (item: T) => number) => {
  const highest = Math.max(...items.map(of));
  return items.filter((item) => of(item) === highest);
};

/**
 * The one who finished the most like it, then the most of them on the first try, then with the least
 * time against the estimate. Among those who are close, the one with the fewest open points.
 */
function choose<T extends { person: Candidate; own: Finished[] }>(people: T[]): T {
  const left = most(
    most(people, ({ own }) => own.length),
    ({ own }) => firstTries(own),
  );
  const paces = left.flatMap(({ own }) => pace(own) ?? []);
  const best = Math.min(...paces);
  const close = left.filter(({ own }) => (pace(own) ?? best) <= best + near);
  return close.sort(
    (a, b) =>
      a.person.openPoints - b.person.openPoints ||
      Math.max(...b.own.map((issue) => issue.alike)) -
        Math.max(...a.own.map((issue) => issue.alike)) ||
      a.person.name.localeCompare(b.person.name),
  )[0]!;
}

/** Finished holds the ones alike. People are only those who could take it now. */
export function choosePeople(finished: Finished[], people: Candidate[]) {
  let left = people
    .map((person) => ({ person, own: finished.filter((issue) => issue.assigneeId === person.id) }))
    .filter(({ own }) => own.length > 0);
  const chosen: Suggested[] = [];
  while (left.length > 0 && chosen.length <= mostOthers) {
    const next = choose(left);
    left = left.filter((one) => one !== next);
    chosen.push({
      ...next.person,
      issues: next.own.map((issue) => issue.key),
      reason: sayReason(next.own, finished.length),
      short: sayShort(next.own),
    });
  }
  const [person = null, ...others] = chosen;
  // Not in the order they were chosen, which would be a ranking.
  others.sort((a, b) => a.openPoints - b.openPoints || a.name.localeCompare(b.name));
  return { person, others };
}

/** The points that more than half of them have, with which ones. */
export function choosePoints(finished: Finished[]) {
  const pointed = finished.filter((issue) => issue.points !== null);
  for (const { points } of pointed) {
    const same = pointed.filter((issue) => issue.points === points);
    if (same.length * 2 > pointed.length) {
      if (!storyPoints.some((value) => value === points)) return null;
      return { points: points!, from: same.map((issue) => issue.key) };
    }
  }
  return null;
}
