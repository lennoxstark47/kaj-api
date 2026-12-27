import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { ticketCheck } from '../src/contract/index.js';
import { hasLongParagraph } from '../src/services/ticket-check/patterns.js';
import { madeUp } from '../src/services/ticket-check/write.js';
import {
  sharedOpenRouter,
  worldWithAi,
  write,
  written,
  type Body,
  type FakeOpenRouter,
} from './helpers/ai.js';
import { createWorld, type Person, type World } from './helpers/world.js';

let router: FakeOpenRouter;
let world: World;
beforeAll(async () => {
  router = await sharedOpenRouter();
  world = await worldWithAi();
});
beforeEach(() => {
  router.asked.length = 0;
});

describe('“Write it for me”', () => {
  it('returns a question when the ticket doesn’t say enough', async () => {
    router.state.reply = () => written(null, 'Who gets the refund?', []);
    const { body } = await write(world, { description: 'Refunds.' }).expect(200);
    expect(body).toEqual({ line: null, pieces: [], question: 'Who gets the refund?' });
  });

  it('refuses a draft with a number or a name that the ticket doesn’t have', async () => {
    router.state.reply = (_body, n) =>
      n === 1 ? written('the money is back within 24 hours') : written('the money is back');
    const { body } = await write(world, { description: 'Give it back at once, please.' });
    expect(body.line).toBe('Done when: the money is back');
    expect(router.questions()).toHaveLength(2);

    expect(madeUp('it takes 3 days', 'It takes 3 days.')).toEqual([]);
    expect(madeUp('১২ টাকা', 'Pay 12 taka')).toEqual([]);
    expect(madeUp('it takes 30 days', 'It takes 3 days.')).toEqual(['30']);
    expect(madeUp('it says “Paid”', 'Say that it is paid')).toEqual([]);
    expect(madeUp('it says “Refunded”', 'Say that it is paid')).toEqual(['refunded']);
  });

  it('splits a paragraph, and drops a piece without a source', async () => {
    router.state.reply = () =>
      JSON.stringify({
        pieces: [
          { title: 'give the money back.', from: 1 },
          { title: 'Show it in the order history', from: 2 },
          { title: 'Write documentation', from: 40 },
          { title: 'Send 5 emails', from: 2 },
          { title: 'Give the money back', from: 1 },
        ],
        question: null,
      });
    const { body } = await write(world, { want: 'pieces' }).expect(200);
    expect(body).toEqual({
      line: null,
      pieces: ['Give the money back', 'Show it in the order history'],
      question: null,
    });
  });

  it('stays in the script of the ticket', async () => {
    const description = 'টাকা ফেরত দিন। Order history তে দেখান, আর ফার্মেসিকে জানান।';
    router.state.reply = (_body, n) =>
      written(n === 1 ? 'the money is back' : 'গ্রাহক order history তে টাকা দেখেন');
    const { body } = await write(world, { title: 'টাকা ফেরত', description }).expect(200);
    expect(body.line).toBe('Done when: গ্রাহক order history তে টাকা দেখেন');
    router.state.reply = () =>
      JSON.stringify({
        pieces: ['Give it back', 'Show it'].map((title) => ({ title, from: 1 })),
        question: null,
      });
    await write(world, { title: 'টাকা ফেরত', description, want: 'pieces' }).expect(503);
  });

  it('is offered for a paragraph that patterns can’t split', async () => {
    const long =
      'People who cancel an order wait a long time for their money because somebody has to do it by hand. The order history doesn’t mention it, so they call us. The pharmacy only hears about it at the end of the week, and by then the medicine has already been packed.';
    const ticket = { type: 'story', title: 'Refunds', description: long } as const;
    expect(hasLongParagraph(ticket, [])).toBe(true);
    expect(hasLongParagraph({ ...ticket, type: 'bug' }, [])).toBe(false);
    expect(hasLongParagraph({ ...ticket, description: long.slice(0, 90) }, [])).toBe(false);
    const { body } = await world.developer
      .post(`${world.base}/projects/MED/ticket-check`, ticket)
      .expect(200);
    expect(body.longParagraph).toBe(true);
    expect(router.asked).toEqual([]);
  });
});

/** A small dictionary in place of a model. */
const english: Record<string, string> = {
  'টাকা ফেরত': 'Refunds',
  'টাকা ফেরত দিন।': 'Give the money back.',
  'অর্ডারের ইতিহাসে দেখান।': 'Show it in the order history.',
  'ফার্মেসিকে জানান।': 'Tell the pharmacy.',
  'পেজটা আরও ভালো করুন।': 'Make the page better.',
  'টাকা ফেরত দেওয়া হয়েছে।': 'The money was given back.',
};
const translate = (body: Body) => {
  const { sentences } = JSON.parse(body.messages[1]!.content) as {
    sentences: { n: number; text: string }[];
  };
  return JSON.stringify({ sentences: sentences.map(({ n, text }) => ({ n, en: english[text] })) });
};
const bangla = {
  type: 'story',
  title: 'টাকা ফেরত',
  description: 'টাকা ফেরত দিন। অর্ডারের ইতিহাসে দেখান। ফার্মেসিকে জানান।\n\nপেজটা আরও ভালো করুন।',
};
const translated = async (body: object, person: Person = world.developer, status = 200) =>
  (await person.post(`${world.base}/projects/MED/ticket-check/translated`, body).expect(status))
    .body as z.infer<typeof ticketCheck>;
const sentTexts = () =>
  router
    .questions()
    .flatMap(
      (one) =>
        JSON.parse(one.body!.messages[1]!.content).sentences.map(
          (it: { text: string }) => it.text,
        ) as string[],
    );

describe('a ticket in another language', () => {
  beforeEach(() => {
    router.state.reply = translate;
  });

  it('gets findings about its own sentences', async () => {
    const answer = await translated(bangla);
    expect(answer).toMatchObject({ checked: true, otherLanguage: true });
    expect(answer.findings).toMatchObject([
      { kind: 'end', add: 'Done when:' },
      {
        kind: 'pieces',
        title: 'This looks like 4 pieces of work',
        pieces: ['টাকা ফেরত দিন', 'অর্ডারের ইতিহাসে দেখান', 'ফার্মেসিকে জানান', 'পেজটা আরও ভালো করুন'],
      },
      {
        kind: 'vague',
        title: '“পেজটা আরও ভালো করুন” can mean many things',
        words: ['পেজটা আরও ভালো করুন'],
      },
    ]);
    // No English that a person didn't write.
    expect(JSON.stringify(answer)).not.toMatch(/pharmacy|order history|money/i);
  });

  it('pays only for a sentence that is new', async () => {
    await translated(bangla);
    expect(router.questions()).toEqual([]);
    const more = `${bangla.description}\n\nDone when: টাকা ফেরত দেওয়া হয়েছে।`;
    const answer = await translated({ ...bangla, description: more });
    expect(answer.findings.map((finding) => finding.kind)).not.toContain('end');
    expect(sentTexts()).toEqual(['টাকা ফেরত দেওয়া হয়েছে।']);
  });

  it('keeps its lists', async () => {
    const description = '১. টাকা ফেরত দিন।\n২. অর্ডারের ইতিহাসে দেখান।\n- ফার্মেসিকে জানান।';
    const answer = await translated({ ...bangla, description, dismissed: ['end'] });
    expect(answer.findings.map((finding) => finding.pieces)).toEqual([
      ['টাকা ফেরত দিন', 'অর্ডারের ইতিহাসে দেখান', 'ফার্মেসিকে জানান'],
    ]);
  });

  it('is not judged by a translation that lost a sentence, or isn’t English', async () => {
    let n = 0;
    for (const wrong of [
      (all: { n: number; en: string }[]) => all.slice(1),
      (all: { n: number; en: string }[]) => all.map((one) => ({ ...one, en: 'টাকা' })),
      (all: { n: number; en: string }[]) => all.map((one) => ({ ...one, n: 1 })),
      (all: { n: number; en: string }[]) => all.map((one) => ({ ...one, en: '' })),
    ]) {
      router.state.reply = (body) => {
        const { sentences } = JSON.parse(body.messages[1]!.content) as {
          sentences: { n: number }[];
        };
        return JSON.stringify({
          sentences: wrong(sentences.map((it) => ({ n: it.n, en: 'Yes' }))),
        });
      };
      n += 1;
      const title = `নতুন টিকিট ${n}`;
      await translated({ ...bangla, title, description: `কাজ ${n}। আরেকটা ${n}।` }, undefined, 503);
    }
  });

  it('is never sent when Kaj can read it, or doesn’t check it', async () => {
    router.state.reply = () => 'must not be asked';
    const plain = { type: 'task', title: 'Refunds', description: 'Give কলকাতা its money back.' };
    const answer = await translated(plain);
    expect(answer).toMatchObject({ checked: true, otherLanguage: false });
    for (const type of ['epic', 'subtask']) {
      expect(await translated({ ...bangla, type, title: 'অন্য' })).toMatchObject({
        checked: false,
      });
    }
    await world.manager.patch(`${world.base}/projects/MED`, { ticketCheck: false }).expect(200);
    expect(await translated({ ...bangla, title: 'অন্য' })).toMatchObject({ checked: false });
    await world.manager.patch(`${world.base}/projects/MED`, { ticketCheck: true }).expect(200);
    expect(router.asked).toEqual([]);
  });

  it('is not sent while only its title is written', async () => {
    const answer = await translated({ ...bangla, description: '' });
    expect(answer.findings.map((finding) => finding.title)).toEqual([
      'Describe what should happen',
    ]);
    expect(router.asked).toEqual([]);
  });

  it('is refused when it is too long, and for a viewer', async () => {
    await translated({ ...bangla, description: 'টাকা ফেরত দিন '.repeat(500) }, undefined, 400);
    await translated(bangla, world.viewer, 403);
    await translated(bangla, world.member, 404);
    const other = await createWorld();
    await translated(bangla, other.admin, 404);
    expect(router.asked).toEqual([]);
  });
});
