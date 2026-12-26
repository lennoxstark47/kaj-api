import { describe, expect, it } from 'vitest';
import { alikeFrom, kinship, readTitles } from '../src/services/suggestions/alike.js';

/* Which titles are alike. The first cases are "What was tested" in docs/11-ai.md. */

const find = (title: string, history: string[]) =>
  readTitles(history.map((one) => ({ title: one })))(title)
    .filter((one) => one.alike >= alikeFrom)
    .sort((a, b) => b.alike - a.alike)
    .map((one) => one.item.title);

const finished = {
  lines: 'Add up the lines for refunds',
  stock: 'Say when stock is low for the order page',
  sort: 'Sort by the earliest date for delivery fees',
  zero: 'Never let a total go below zero for refunds',
  pages: 'Split a list into pages for supplier invoices',
};
const open: [title: string, like: string | null][] = [
  ['Hide most of a phone number for repeat orders', null],
  ['Split a list into pages for supplier invoices', finished.pages],
  ['Show amounts with two decimals for refunds', null],
  ['Count each item once for the pharmacy list', null],
  ['Never let a total go below zero for the order page', finished.zero],
  ['Count each item once for the order page', null],
  ['Add up the lines for repeat orders', finished.lines],
  ['Take a percentage off for the basket', null],
  ['Sort by the earliest date for the pharmacy list', finished.sort],
  ['Sort by the earliest date for the basket', finished.sort],
];

describe('the simulation', () => {
  it.each(open)('"%s" is like %s', (title, like) => {
    const history = Object.values(finished);
    expect(find(title, history)).toEqual(like ? [like] : []);
    // The same when the open ones are in the project too, and make other words common.
    const all = [...history, ...open.map(([other]) => other).filter((other) => other !== title)];
    expect(find(title, all).filter((one) => history.includes(one))).toEqual(like ? [like] : []);
  });

  it('knows its limit: the same thing in other words is missed', () => {
    for (const title of [
      'Sum every row on the receipt',
      'Order things by when they are due',
      'Warn when a medicine is nearly gone',
      'ফেরতের লাইনগুলো যোগ করা',
    ]) {
      expect(find(title, Object.values(finished)), title).toEqual([]);
    }
  });
});

describe('titles in Bangla', () => {
  const history = ['ওষুধের দাম যোগ করা', 'অর্ডারের পাতা ভাগ করা', 'ফেরতের টাকা দেখানো'];
  it.each([
    ['ওষুধের দাম দেখানো', 'ওষুধের দাম যোগ করা'],
    ['অর্ডারের পাতা ছোট করা', 'অর্ডারের পাতা ভাগ করা'],
    ['ফেরতের টাকা দেখানো হোক', 'ফেরতের টাকা দেখানো'],
  ])('"%s" is like "%s"', (title, like) => {
    expect(find(title, history)).toEqual([like]);
  });
  it('that share nothing are not alike', () => {
    expect(find('রাইডারের অবস্থান', history)).toEqual([]);
  });
});

describe('two titles', () => {
  it('are alike whatever their capitals, marks and spelling of a word', () => {
    expect(find('add up the LINES, for refunds!', [finished.lines])).toHaveLength(1);
    expect(find('Add up the line for refund', [finished.lines])).toHaveLength(1);
  });
  it('are not alike because they share common words', () => {
    const many = Array.from({ length: 30 }, (_, n) => `Show the report for the team ${n}`);
    expect(find('Show the invoice for the customer', [...many, finished.stock])).toEqual([]);
  });
  it('are alike in a new project too, where nearly every title starts the same way', () => {
    const history = ['prescription', 'order', 'payment'].map(
      (what) => `Send a reminder when a ${what} is late`,
    );
    expect(find('Send a reminder when a delivery is late', history)).toHaveLength(3);
    expect(find('Pay riders when a delivery is late', [...history, 'Pay riders'])).not.toContain(
      history[0],
    );
  });
  it('without any word give no answer', () => {
    expect(find('!!! 🎉 ???', ['!!!', '🎉', finished.lines])).toEqual([]);
    expect(find('Anything', [])).toEqual([]);
  });
});

it('type, epic and labels only put alike titles in order', () => {
  const task = { type: 'task', parentId: 'a', labels: ['api', 'web'] };
  expect(kinship(task, { type: 'task', parentId: 'a', labels: ['web'] })).toBe(3);
  expect(kinship(task, { type: 'bug', parentId: 'b', labels: ['mcp'] })).toBe(0);
  // Two tickets without an epic have nothing in common.
  expect(kinship({ ...task, parentId: null }, { ...task, parentId: null, labels: [] })).toBe(1);
});
