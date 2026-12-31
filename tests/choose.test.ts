import { describe, expect, it } from 'vitest';
import {
  choosePeople,
  choosePoints,
  sayTime,
  sayTries,
  type Finished,
} from '../src/services/suggestions/choose.js';

/* The choice and its words, from counts alone. Reading them is in tests/suggestions.test.ts. */

let number = 0;
const done = (assigneeId: string | null, fields: Partial<Finished> = {}): Finished => ({
  key: `MED-${(number += 1)}`,
  assigneeId,
  alike: 0.6,
  fixes: [],
  merged: true,
  minutes: null,
  estimateMinutes: null,
  points: null,
  ...fields,
});
const person = (id: string, openPoints = 0) => ({ id, name: id, openPoints });
const team = [person('Arif', 6), person('Priya', 9), person('Tom', 8)];
const first = (finished: Finished[], people = team) => choosePeople(finished, people).person?.name;

describe('the person', () => {
  it('is the one who finished the most like it, whatever the rest', () => {
    const fixed = { fixes: ['tests' as const], minutes: 900, estimateMinutes: 60 };
    expect(first([done('Priya', fixed), done('Priya', fixed), done('Arif')])).toBe('Priya');
  });
  it('then the one with more of them on the first try', () => {
    expect(first([done('Priya'), done('Arif', { fixes: ['review'] })])).toBe('Priya');
  });
  it('then the one who took less time against the estimate', () => {
    const took = (minutes: number) => ({ minutes, estimateMinutes: 100 });
    expect(first([done('Priya', took(90)), done('Arif', took(200))])).toBe('Priya');
  });
  it('and among those who are close, the one with fewer open points', () => {
    const took = (minutes: number) => ({ minutes, estimateMinutes: 100 });
    expect(first([done('Priya', took(90)), done('Arif', took(110))])).toBe('Arif');
    expect(first([done('Priya', took(90)), done('Arif')])).toBe('Arif');
    expect(first([done('Priya'), done('Tom'), done('Arif')])).toBe('Arif');
  });
  it('is never someone who finished nothing like it, or who left', () => {
    expect(choosePeople([done('Gone'), done(null)], team)).toEqual({ person: null, others: [] });
    expect(choosePeople([], team)).toEqual({ person: null, others: [] });
  });
  it('is followed by at most two others, by open points and not by who did best', () => {
    const people = [...team, person('Nadia', 1)];
    const finished = [
      ...[1, 2].map(() => done('Priya')),
      done('Tom'),
      done('Arif'),
      done('Nadia', { fixes: ['tests'] }),
    ];
    const { person: chosen, others } = choosePeople(finished, people);
    expect(chosen!.name).toBe('Priya');
    expect(others.map((one) => one.name)).toEqual(['Arif', 'Tom']);
  });
});

describe('the reason', () => {
  const say = (own: Partial<Finished>[], more = 0) => {
    const finished = [
      ...own.map((one) => done('Arif', one)),
      ...Array.from({ length: more }, () => done(null)),
    ];
    const { reason, short } = choosePeople(finished, team).person!;
    return [reason, short];
  };
  const tests = ['tests' as const];
  it.each<[string, Partial<Finished>[], number, string, string]>([
    [
      'three on the first try, with time',
      [{ minutes: 240 }, { minutes: 180 }, { minutes: 210 }],
      2,
      'Finished 3 issues like this one. All were merged on the first try, in about 3 h 30 min each.',
      '3 like it, all on the first try, 3 h 30 min each',
    ],
    [
      'two on the first try',
      [{}, {}],
      0,
      'Finished 2 issues like this one. Both were merged on the first try.',
      '2 like it, both on the first try',
    ],
    [
      'two of three on the first try',
      [{ minutes: 240 }, { minutes: 240 }, { minutes: 240, fixes: tests }],
      0,
      'Finished 3 issues like this one. 2 were merged on the first try. They took about 4 h each.',
      '3 like it, 2 on the first try, 4 h each',
    ],
    [
      'none on the first try',
      [{ fixes: tests }, { fixes: ['review'] }],
      0,
      'Finished 2 issues like this one. Each needed another try.',
      '2 like it, each needed another try',
    ],
    [
      'the only one, fixed once',
      [{ fixes: tests, minutes: 120 }],
      0,
      'Finished the only issue like this one. It needed a second try, because the tests found a mistake.',
      '1 like it, fixed once, 2 h',
    ],
    [
      'one of several, on the first try',
      [{ minutes: 120 }],
      1,
      'Finished 1 issue like this one. It was merged on the first try, in 2 h.',
      '1 like it, first try, 2 h',
    ],
    [
      'one without pull requests, moved back twice',
      [{ merged: false, fixes: ['moved', 'moved'] }],
      1,
      'Finished 1 issue like this one. It needed 3 tries, because it was moved back.',
      '1 like it, fixed twice',
    ],
    [
      'one fixed for two reasons',
      [{ fixes: ['tests', 'review'] }],
      1,
      'Finished 1 issue like this one. It needed 3 tries.',
      '1 like it, fixed twice',
    ],
    [
      'time on only some of them',
      [{ minutes: 60 }, {}],
      0,
      'Finished 2 issues like this one. Both were merged on the first try.',
      '2 like it, both on the first try',
    ],
  ])('for %s', (_name, own, more, reason, short) => {
    expect(say(own, more)).toEqual([reason, short]);
  });
});

it.each([
  [1, '5 min'],
  [42, '40 min'],
  [58, '1 h'],
  [120, '2 h'],
  [205, '3 h 30 min'],
  [1441, '24 h'],
])('%i minutes are about %s', (minutes, words) => {
  expect(sayTime(minutes)).toBe(words);
});

it.each([
  [0, 'First try'],
  [1, 'Fixed once'],
  [2, 'Fixed twice'],
  [5, 'Fixed 5 times'],
])('%i fixes are "%s"', (fixes, words) => {
  expect(sayTries(fixes)).toBe(words);
});

describe('the points', () => {
  const having = (...points: (number | null)[]) =>
    points.map((one) => done('Arif', { points: one }));
  it('are those that more than half have, with which ones', () => {
    const finished = having(3, 5, 3, null, 3);
    expect(choosePoints(finished)).toEqual({
      points: 3,
      from: [0, 2, 4].map((index) => finished[index]!.key),
    });
    expect(choosePoints(having(8))!.points).toBe(8);
  });
  it('does not suggest a legacy majority', () => {
    expect(choosePoints(having(0, 0))).toBeNull();
    expect(choosePoints(having(4, 4, 5))).toBeNull();
  });
  it('are left out when they differ, or nobody gave any', () => {
    expect(choosePoints(having(3, 5))).toBeNull();
    expect(choosePoints(having(null, null))).toBeNull();
    expect(choosePoints([])).toBeNull();
  });
});
