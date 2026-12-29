import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Job } from '../../src/services/ai/ask.js';
import { askOpenRouter, readKey, readOffers } from '../../src/services/ai/openrouter.js';
import { chosen, type JobName } from '../../src/services/ai/models.js';
import { checkTicket, type Finding } from '../../src/services/ticket-check/patterns.js';
import { prepareTranslation, takeApart } from '../../src/services/ticket-check/translate.js';
import { prepareEnd, preparePieces } from '../../src/services/ticket-check/write.js';
import { prepareDiscussion } from '../../src/services/catch-up/discussion.js';
import {
  inParts,
  prepareConflicts,
  prepareEpics,
  prepareTickets,
} from '../../src/services/project-drafts/asking.js';
import { discussions } from './discussions.js';
import { readSets, says } from './documents.js';
import { ends, others, paragraphs } from './examples.js';

/*
 * npm run ai:compare -- [answers.md] [job ...] [model ...]
 *
 * Asks each model the same questions as Kaj does, with the same limits, and counts right answers. It
 * spends money: about 1 cent for 4 models. The key is OPENROUTER_API_KEY in .env, which only this
 * script uses. Kaj itself uses the key that an admin saves for their workspace.
 */

const candidates = [
  'deepseek/deepseek-v4.1-flash-1214',
  'qwen/qwen4-35b-a3b',
  'google/gemma-4-26b-a4b-it',
  'tencent/hy4-flash',
];
const atOnce = 6;

process.env.KAJ_URL ??= 'http://localhost:5173';
const key = process.env.OPENROUTER_API_KEY;
if (!key) {
  console.error('Put OPENROUTER_API_KEY in .env first.');
  process.exit(1);
}
const [file, ...wished] = process.argv.slice(2);
const isJob = (name: string): name is JobName => Object.hasOwn(chosen, name);
const jobs = wished.some(isJob) ? wished.filter(isJob) : (Object.keys(chosen) as JobName[]);
const named = wished.filter((name) => !isJob(name));
const models = named.length > 0 ? named : candidates;

type Outcome = {
  job: string;
  example: string;
  /** Empty when it is right. */
  wrong: string | null;
  answer: string;
  /** Findings about a translated ticket, to be marked by someone who knows the language. */
  findings?: { said: number; wrong: number };
  tokensIn: number;
  tokensOut: number;
  cost: number;
  ms: number;
};

async function ask<T, R>(
  model: string,
  { job, text, keep }: { job: Job<T>; text: string; keep: (answer: T) => R | null },
) {
  const started = performance.now();
  const { $schema: _version, ...schema } = z.toJSONSchema(job.answer);
  try {
    const said = await askOpenRouter({
      key: key!,
      models: [model],
      instructions: job.instructions,
      text,
      shape: { name: job.name, schema },
      mostTokensOut: job.mostTokensOut,
      temperature: job.temperature,
      seconds: job.seconds ?? 30,
    });
    let kept: R | null = null;
    try {
      kept = keep(job.answer.parse(JSON.parse(said.text ?? '')));
    } catch {
      // The wrong shape. Kaj would ask the second model.
    }
    const { tokensIn, tokensOut, cost } = said;
    const ms = performance.now() - started;
    return { kept, raw: said.text ?? 'no answer', tokensIn, tokensOut, cost, ms };
  } catch (error) {
    const ms = performance.now() - started;
    const raw = error instanceof Error ? error.message : 'failed';
    return { kept: null, raw, tokensIn: 0, tokensOut: 0, cost: 0, ms };
  }
}

/** What is wrong with a text, if anything. */
const judge = (text: string, must: RegExp[] = [], never: RegExp[] = []) => {
  const missing = must.find((words) => !words.test(text));
  const extra = never.find((words) => words.test(text));
  return missing ? `lacks ${missing}` : extra ? `made up ${extra}` : null;
};

const sets = jobs.some((job) => job.startsWith('draft-')) ? await readSets() : [];
const epicNames = [
  'Booking',
  'Calendars',
  'Messages',
  'Front desk',
  'Stock',
  'Deliveries',
  'Office',
];

const work: Record<JobName, ((model: string) => Promise<Outcome>)[]> = {
  write: ends.map((one) => async (model: string): Promise<Outcome> => {
    const { kept, raw, ...rest } = await ask(model, prepareEnd(one.ticket));
    const answer = kept ? (kept.line ?? `Asks: ${kept.question}`) : `Unusable: ${raw}`;
    const wrong = !kept
      ? 'unusable'
      : (one.wants === 'draft') !== (kept.line !== null)
        ? `wanted a ${one.wants}`
        : kept.line === null
          ? null
          : judge(kept.line, one.must, one.never);
    return { job: 'write', example: one.ticket.title, wrong, answer, ...rest };
  }),
  split: paragraphs.map((one) => async (model: string): Promise<Outcome> => {
    const { kept, raw, ...rest } = await ask(model, preparePieces(one.ticket));
    const answer = kept
      ? kept.question
        ? `Asks: ${kept.question}`
        : kept.pieces.join('; ') || 'Nothing to split'
      : `Unusable: ${raw}`;
    const count = kept?.pieces.length ?? 0;
    const wrong = !kept
      ? 'unusable'
      : count < one.least || count > one.most
        ? `${count} pieces`
        : count === 0
          ? null
          : judge(kept.pieces.join('\n'), one.must, one.never);
    return { job: 'split', example: one.ticket.title, wrong, answer, ...rest };
  }),
  translate: others.map((one) => async (model: string): Promise<Outcome> => {
    const { wanted, putTogether } = takeApart(one.ticket);
    const { kept, raw, ...rest } = await ask(model, prepareTranslation(wanted));
    const base = { job: 'translate', example: one.ticket.title, ...rest };
    if (!kept) return { ...base, wrong: 'unusable', answer: `Unusable: ${raw}` };
    const { english, backToTheirs } = putTogether(kept);
    const found = backToTheirs(checkTicket(english) ?? []);
    const kinds = found.map((finding) => finding.kind);
    const extra = kinds.filter((kind) => !one.says.includes(kind));
    const missing = one.says.filter((kind) => !kinds.includes(kind));
    const pieces = found.find((finding) => finding.kind === 'pieces')?.pieces.length;
    const wrong =
      [
        ...extra.map((kind) => `extra: ${kind}`),
        ...missing.map((kind) => `missed: ${kind}`),
        ...(one.pieces && pieces && pieces !== one.pieces ? [`${pieces} pieces`] : []),
      ].join(', ') || null;
    const say = (finding: Finding) =>
      finding.pieces.length > 0 ? `${finding.title}: ${finding.pieces.join('; ')}` : finding.title;
    return {
      ...base,
      wrong,
      findings: { said: kinds.length, wrong: extra.length },
      answer: `${english.title} / ${english.description.replace(/\n+/g, ' / ')} → ${found.map(say).join(' | ') || 'nothing'}`,
    };
  }),
  'catch-up': discussions.map((one) => async (model: string): Promise<Outcome> => {
    const newestFirst = one.comments
      .map(([name, body]) => ({ by: { id: name, name }, throughClaude: false, body }))
      .reverse();
    const prepared = prepareDiscussion(one.title, newestFirst);
    const { kept, raw, ...rest } = await ask(model, prepared);
    const base = { job: 'catch-up', example: one.title, ...rest };
    if (!kept) return { ...base, wrong: 'unusable', answer: `Unusable: ${raw}` };
    const wrong = (['decided', 'open'] as const).flatMap((part) => {
      const { must, never, most = 4 } = one[part];
      const said = kept[part].map(({ text }) => text);
      const problem = said.length > most ? `${said.length} statements` : null;
      const bad = problem ?? judge(said.join('\n'), must, never);
      return bad ? [`${part}: ${bad}`] : [];
    });
    const say = (part: 'decided' | 'open') =>
      kept[part].map(({ text, from }) => `${text} [${from.join(', ')}]`).join(' ') || 'nothing';
    return {
      ...base,
      wrong: wrong.join('; ') || null,
      answer: `Decided: ${say('decided')} Open: ${say('open')}`,
    };
  }),
  'draft-epics': sets.map(({ name, asked }) => async (model: string): Promise<Outcome> => {
    const { kept, raw, ...rest } = await ask(model, prepareEpics(asked, []));
    const count = kept?.length ?? 0;
    const wrong = !kept ? 'unusable' : count < 3 || count > 8 ? `${count} epics` : null;
    const answer = kept?.join(', ') ?? `Unusable: ${raw}`;
    return { job: 'draft-epics', example: name, wrong, answer, ...rest };
  }),
  // Right when 9 of 10 requirements in this part have a ticket that names them.
  'draft-tickets': sets.flatMap(({ name, asked, key }) =>
    inParts(asked).map((part, index) => async (model: string): Promise<Outcome> => {
      const { kept, raw, ...rest } = await ask(model, prepareTickets(part, epicNames));
      const mine = key.requirements.filter(({ text }) => part.some((one) => says(one.text, text)));
      const missed = mine.filter(
        ({ text }) =>
          !kept?.tickets.some((one) => one.sources.some((from) => says(from.text, text))),
      );
      return {
        job: 'draft-tickets',
        example: `${name}, part ${index + 1}`,
        wrong: !kept
          ? 'unusable'
          : missed.length > mine.length * 0.1
            ? `no ticket: ${missed.map(({ summary }) => summary).join('; ')}`
            : null,
        answer: kept?.tickets.map(({ title }) => title).join('; ') ?? `Unusable: ${raw}`,
        ...rest,
      };
    }),
  ),
  // Right when every planted contradiction is found, with at most 3 questions besides.
  'draft-conflicts': sets.map(({ name, asked, key }) => async (model: string): Promise<Outcome> => {
    const statements = asked
      .filter((one) => key.requirements.some(({ text }) => says(one.text, text)))
      .map(({ text }) => text);
    const { kept, raw, ...rest } = await ask(model, prepareConflicts(statements));
    const missed = key.contradictions.filter(
      ({ between }) =>
        !kept?.some(({ a, b }) =>
          between.every((text) => says(statements[a]!, text) || says(statements[b]!, text)),
        ),
    );
    const extra = (kept?.length ?? 0) - (key.contradictions.length - missed.length);
    return {
      job: 'draft-conflicts',
      example: name,
      wrong: !kept
        ? 'unusable'
        : missed.length > 0
          ? `missed: ${missed.map(({ about }) => about).join('; ')}`
          : extra > 3
            ? `${extra} more`
            : null,
      answer: kept?.map(({ question }) => question).join(' ') ?? `Unusable: ${raw}`,
      ...rest,
    };
  }),
};
const asked = jobs.flatMap((job) => work[job]);

async function run(model: string) {
  const outcomes: Outcome[] = [];
  let next = 0;
  const worker = async () => {
    while (next < asked.length) {
      const index = next++;
      outcomes[index] = await asked[index]!(model);
    }
  };
  await Promise.all(Array.from({ length: atOnce }, worker));
  return { model, outcomes };
}

const before = (await readKey(key))?.spent ?? 0;
const [results, offers] = await Promise.all([Promise.all(models.map(run)), readOffers()]);

const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);
const lines = [
  '| Job | Model | Right | Tokens in, out | Cost each | Middle, slowest | Findings wrong |',
  '|---|---|---|---|---|---|---|',
];
for (const job of jobs) {
  for (const { model, outcomes } of results) {
    const mine = outcomes.filter((one) => one.job === job);
    const times = mine.map((one) => one.ms).sort((a, b) => a - b);
    const mean = (pick: (one: Outcome) => number) => sum(mine.map(pick)) / mine.length;
    const said = sum(mine.map((one) => one.findings?.said ?? 0));
    const bad = sum(mine.map((one) => one.findings?.wrong ?? 0));
    lines.push(
      `| ${[
        job,
        `${model}${chosen[job].first === model ? ' (first)' : chosen[job].second === model ? ' (second)' : ''}`,
        `${mine.filter((one) => one.wrong === null).length} of ${mine.length}`,
        `${Math.round(mean((one) => one.tokensIn))}, ${Math.round(mean((one) => one.tokensOut))}`,
        `$${mean((one) => one.cost).toFixed(6)}`,
        `${(times[Math.floor(times.length / 2)]! / 1000).toFixed(1)} s, ${(times.at(-1)! / 1000).toFixed(1)} s`,
        job === 'translate' ? `${bad} of ${said}` : '',
      ].join(' | ')} |`,
    );
  }
}
console.log(lines.join('\n'));
const total = sum(results.flatMap(({ outcomes }) => outcomes.map((one) => one.cost)));
console.log(`\nIn all: $${total.toFixed(5)}`);
for (const { model } of results) {
  if (!offers.has(model)) console.log(`No provider that Kaj may use has ${model}`);
}

if (file) {
  const cell = (text: string) => text.replaceAll('|', '/').replace(/\s+/g, ' ');
  const answers = results.flatMap(({ model, outcomes }) => [
    `\n## ${model}\n`,
    '| Job | Ticket | Answer | Judged |',
    '|---|---|---|---|',
    ...outcomes.map(
      (one) =>
        `| ${one.job} | ${cell(one.example)} | ${cell(one.answer)} | ${one.wrong ? cell(one.wrong) : 'Right'} |`,
    ),
  ]);
  await writeFile(file, [...lines, ...answers, ''].join('\n'));
}
// OpenRouter adds the last ones up a little later.
await new Promise((done) => setTimeout(done, 5000));
const after = (await readKey(key))?.spent ?? 0;
console.log(`The key says: $${(after - before).toFixed(5)}`);
