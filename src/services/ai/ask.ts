import { z } from 'zod';
import type { Ctx } from '../context.js';
import { AppError } from '../errors.js';
import { limits } from '../rate-limit.js';
import { fingerprint, recall, remember } from './answers.js';
import { pairFor, type JobName, type OwnChoice } from './models.js';
import { OpenRouterAway, OpenRouterError } from './errors.js';
import { askOpenRouter, type Said } from './openrouter.js';
import { readForAsking } from './settings.js';
import { mostCost, setAside, settle } from './spending.js';

/*
 * One way to ask a model. A model has no tools and changes nothing: it returns a draft, and a person
 * uses it through the same services and permissions as always.
 */

export type Job<T> = {
  name: JobName;
  /** Always the same. What people wrote goes in the text, never here. */
  instructions: string;
  /** Checked again here, because not every provider keeps to it. */
  answer: z.ZodType<T>;
  /** The most letters that are sent. */
  mostText: number;
  mostTokensOut: number;
  /** 0 where the same text should get the same answer. Left out, the provider chooses. */
  temperature?: number;
  /** When false, whoever asks remembers the parts of the answer. */
  remember: boolean;
  /** What the person can do when no model could answer. */
  instead: string;
  /** How long to wait, when 30 seconds are too short for the answer. */
  seconds?: number;
  /** One press that asks several questions counts by itself, not each of them. */
  counted?: false;
  /** An answer that could be right, but that the second model is asked about too. */
  doubt?(answer: T): boolean;
};

const couldNot = ({ instead }: Job<unknown>) =>
  new AppError(503, 'ai_failed', `AI couldn’t do this. ${instead}`);

/** What to tell the person. The first two are for an admin to solve. */
function explain(job: Job<unknown>, error: OpenRouterError | OpenRouterAway) {
  if (!(error instanceof OpenRouterError)) return couldNot(job);
  if (error.status === 401) {
    return new AppError(
      503,
      'ai_key',
      'OpenRouter doesn’t accept the key. A workspace admin can replace it in Settings, AI.',
    );
  }
  const refusal = error.kind === 'refusal' || error.kind === 'content_policy_violation';
  if (error.status === 402 || (error.status === 403 && !refusal)) {
    return new AppError(
      503,
      'ai_credit',
      'OpenRouter won’t answer with this key. A workspace admin can check its credit and limit there.',
    );
  }
  return couldNot(job);
}

const schemas = new Map<JobName, object>();
function schemaOf(job: Job<unknown>) {
  let schema = schemas.get(job.name);
  if (!schema) {
    const { $schema: _version, ...rest } = z.toJSONSchema(job.answer);
    schemas.set(job.name, (schema = rest));
  }
  return schema;
}

/** Asks one time, and writes down what it cost whatever happens. */
async function once(
  ctx: Ctx,
  key: string,
  job: Job<unknown>,
  models: string[],
  text: string,
  check: (said: Said) => boolean,
) {
  const schema = schemaOf(job);
  const most = mostCost(`${job.instructions}${text}${JSON.stringify(schema)}`, job.mostTokensOut);
  const id = await setAside(ctx, job.name, models[0]!, most);
  const started = performance.now();
  const taken = () => Math.round(performance.now() - started);
  try {
    const said = await askOpenRouter({
      key,
      models,
      instructions: job.instructions,
      text,
      shape: { name: job.name, schema },
      mostTokensOut: job.mostTokensOut,
      temperature: job.temperature,
      seconds: job.seconds ?? 30,
    });
    const good = check(said);
    await settle(ctx, id, {
      result: good ? 'done' : said.refused ? 'refused' : 'shape',
      milliseconds: taken(),
      model: said.model,
      tokensIn: said.tokensIn,
      tokensOut: said.tokensOut,
      cost: said.cost,
    });
    return said;
  } catch (error) {
    if (!(error instanceof OpenRouterError || error instanceof OpenRouterAway)) throw error;
    const cost = error instanceof OpenRouterError ? error.cost : null;
    await settle(ctx, id, { result: 'failed', milliseconds: taken(), cost });
    throw explain(job, error);
  }
}

const makerOf = (model: string) => model.split('/')[0]!;

type Dated<R> = { kept: R; writtenAt: Date };

/** Requests that are being answered, so that pressing twice asks once. Enough for one server process. */
const waiting = new Map<string, Promise<unknown>>();

/**
 * Asks a model, unless the same was asked before. The person must be allowed to see the text and to
 * use AI, which the caller checks. keep turns the answer into what is needed, or into nothing when
 * the answer says something it shouldn't: then the second model is asked, once.
 */
export const askModel = async <T, R>(
  ctx: Ctx,
  job: Job<T>,
  text: string,
  keep: (answer: T) => R | null,
): Promise<R> => (await askWithDate(ctx, job, text, keep)).kept;

/** The same, with when the answer was written, which can be days ago. */
export async function askWithDate<T, R>(
  ctx: Ctx,
  job: Job<T>,
  text: string,
  keep: (answer: T) => R | null,
): Promise<Dated<R>> {
  const { key, own } = await readForAsking(ctx);
  const pair = pairFor(job.name, own);
  const read = (answer: unknown) => {
    const parsed = job.answer.safeParse(answer);
    return parsed.success ? keep(parsed.data) : null;
  };
  const print = printOf(job, own, text);
  if (job.remember) {
    const known = (await recall(ctx, [print])).get(print);
    const kept = known ? read(known.answer) : null;
    if (kept !== null) return { kept, writtenAt: known!.writtenAt };
  }
  const same = `${ctx.workspaceId} ${print}`;
  const running = waiting.get(same) as Promise<Dated<R>> | undefined;
  if (running) return running;

  const work = async (): Promise<Dated<R>> => {
    if (job.counted !== false) limits.aiRequests.take(ctx.userId);
    type Found = { answer: unknown; kept: R; doubtful: boolean };
    let found: Found | null = null;
    const check = (said: Said) => {
      if (said.text === null) return false;
      let answer: unknown;
      try {
        answer = JSON.parse(said.text);
      } catch {
        return false;
      }
      const kept = read(answer);
      if (kept === null) return false;
      const doubtful = job.doubt?.(job.answer.parse(answer)) ?? false;
      // The second model has the last word, whatever it says.
      found = { answer, kept, doubtful };
      return true;
    };
    const said = await once(ctx, key, job, [pair.first, pair.second], text, check);
    // TypeScript doesn't see that check() fills it.
    const first = found as Found | null;
    // OpenRouter writes the version in its own way, but the two are always by different makers.
    if ((!first || first.doubtful) && makerOf(said.model) !== makerOf(pair.second)) {
      try {
        await once(ctx, key, job, [pair.second], text, check);
      } catch (error) {
        // Without a second opinion, the first one is what there is.
        if (!first || !(error instanceof AppError)) throw error;
      }
    }
    const done = found as Found | null;
    if (!done) throw couldNot(job);
    if (job.remember) await remember(ctx, job.name, new Map([[print, done.answer]]));
    return { kept: done.kept, writtenAt: new Date() };
  };
  const promise = work().finally(() => waiting.delete(same));
  waiting.set(same, promise);
  return promise;
}

/** Changes with the job, its instructions, the models and the text. */
export function printOf(
  job: Pick<Job<unknown>, 'name' | 'instructions'>,
  own: OwnChoice,
  text: string,
) {
  const { first, second } = pairFor(job.name, own);
  return fingerprint(job.name, first, second, job.instructions, text);
}
