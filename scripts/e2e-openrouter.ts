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

function reply({ messages, response_format: format }: Body) {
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
