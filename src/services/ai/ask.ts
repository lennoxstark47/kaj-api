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
  /** When false, whoever asks remembers the parts of the answer. */
  remember: boolean;
};

const couldNot = () =>
  new AppError(503, 'ai_failed', 'AI couldn’t do this. You can still write it yourself.');

/** What to tell the person. The first two are for an admin to solve. */
function explain(error: OpenRouterError | OpenRouterAway) {
  if (!(error instanceof OpenRouterError)) return couldNot();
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
  return couldNot();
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
      seconds: 30,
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
    throw explain(error);
  }
}

const makerOf = (model: string) => model.split('/')[0]!;

/** Requests that are being answered, so that pressing twice asks once. Enough for one server process. */
const waiting = new Map<string, Promise<unknown>>();

/**
 * Asks a model, unless the same was asked before. The person must be allowed to see the text and to
 * use AI, which the caller checks. keep turns the answer into what is needed, or into nothing when
 * the answer says something it shouldn't: then the second model is asked, once.
 */
export async function askModel<T, R>(
  ctx: Ctx,
  job: Job<T>,
  text: string,
  keep: (answer: T) => R | null,
): Promise<R> {
  const { key, own } = await readForAsking(ctx);
  const pair = pairFor(job.name, own);
  const read = (answer: unknown) => {
    const parsed = job.answer.safeParse(answer);
    return parsed.success ? keep(parsed.data) : null;
  };
  const print = printOf(job, own, text);
  if (job.remember) {
    const known = read((await recall(ctx, [print])).get(print));
    if (known !== null) return known;
  }
  const same = `${ctx.workspaceId} ${print}`;
  const running = waiting.get(same) as Promise<R> | undefined;
  if (running) return running;

  const work = async (): Promise<R> => {
    limits.aiRequests.take(ctx.userId);
    let found: { answer: unknown; kept: R } | null = null;
    const check = (said: Said) => {
      if (said.text === null) return false;
      let answer: unknown;
      try {
        answer = JSON.parse(said.text);
      } catch {
        return false;
      }
      const kept = read(answer);
      if (kept !== null) found = { answer, kept };
      return kept !== null;
    };
    const said = await once(ctx, key, job, [pair.first, pair.second], text, check);
    // OpenRouter writes the version in its own way, but the two are always by different makers.
    if (!found && makerOf(said.model) !== makerOf(pair.second)) {
      await once(ctx, key, job, [pair.second], text, check);
    }
    // TypeScript doesn't see that check() fills it.
    const done = found as { answer: unknown; kept: R } | null;
    if (!done) throw couldNot();
    if (job.remember) await remember(ctx, job.name, new Map([[print, done.answer]]));
    return done.kept;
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
