import { startFakeOpenRouter, type Body } from '../tests/helpers/fake-openrouter.js';

/* Models for the browser tests, played by a few fixed answers. Nothing leaves this computer. */

const english: Record<string, string> = {
  'টাকা ফেরত': 'Refunds',
  'টাকা ফেরত দিন।': 'Give the money back.',
  'অর্ডারের ইতিহাসে দেখান।': 'Show it in the order history.',
  'ফার্মেসিকে জানান।': 'Tell the pharmacy.',
  'গ্রাহক পুরো টাকা পেয়েছেন।': 'The customer has the full amount.',
};
type Sentences = { sentences: { n: number; text: string }[] };

type Discussion = { comments: { n: number; text: string }[] };

/** "Agreed: ..." was decided and "Open: ..." wasn't. */
function readDiscussion({ comments }: Discussion) {
  if (comments.some(({ text }) => text.includes('Nobody can read this'))) return 'no answer';
  const said = (label: string) =>
    comments
      .filter(({ text }) => text.startsWith(label))
      .map(({ n, text }) => ({ text: text.slice(label.length), from: [n] }));
  return JSON.stringify({ decided: said('Agreed: '), open: said('Open: ') });
}

type Groups = { sentences: { sentences: { n: number; text: string }[] }[] };
type Statements = { statements: { n: number; text: string }[]; pairs: { a: number; b: number }[] };

/** Makes an issue of each sentence, and finds that two that can cancel something contradict each other. */
function draft(job: string, content: string) {
  if (job === 'draft-epics') return JSON.stringify({ epics: ['Booking', 'Calendar'] });
  if (job === 'draft-tickets') {
    const all = (JSON.parse(content) as Groups).sentences.flatMap((group) => group.sentences);
    if (all.some(({ text }) => text.includes('Nobody can draft this'))) return 'no answer';
    return JSON.stringify({
      tickets: all.map(({ n, text }) => ({
        from: [n],
        title: text.split(' ').slice(0, 8).join(' '),
        type: 'story',
        epic: /doctor/i.test(text) ? 2 : 1,
        done: text.replace(/\.$/, ''),
        points: 3,
      })),
    });
  }
  const { statements, pairs } = JSON.parse(content) as Statements;
  const cancels = (n: number) => /can cancel/i.test(statements.find((one) => one.n === n)!.text);
  const found = pairs.find(({ a, b }) => cancels(a) && cancels(b));
  const question = 'How late can a patient cancel?';
  return JSON.stringify({ conflicts: found ? [{ ...found, question }] : [] });
}

function reply({ messages, response_format: format }: Body) {
  if (format.json_schema.name.startsWith('draft-')) {
    return draft(format.json_schema.name, messages[1]!.content);
  }
  if (format.json_schema.name === 'catch-up') {
    return readDiscussion(JSON.parse(messages[1]!.content) as Discussion);
  }
  const { sentences } = JSON.parse(messages[1]!.content) as Sentences;
  const all = sentences.map((one) => one.text).join(' ');
  if (format.json_schema.name === 'translate') {
    const said = sentences.map(({ n, text }) => ({ n, en: english[text] ?? 'Something else.' }));
    return JSON.stringify({ sentences: said });
  }
  if (all.includes('Nobody can do this')) return 'no answer';
  if (format.json_schema.name === 'split') {
    const pieces = ['Give the money back by itself', 'Show refunds in the order history'];
    return JSON.stringify({ pieces: pieces.map((title) => ({ title, from: 1 })), question: null });
  }
  return JSON.stringify(
    all.includes('money')
      ? { done_when: 'the customer sees the money in the order history', from: [1], question: null }
      : { done_when: null, from: [], question: 'Who gets the refund?' },
  );
}

export async function startOpenRouterForBrowsers() {
  process.env.OPENROUTER_URL ??= 'http://127.0.0.1:47182';
  return startFakeOpenRouter(reply);
}
