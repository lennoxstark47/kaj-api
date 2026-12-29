import { z } from 'zod';
import { config } from '../../config.js';
import { OpenRouterAway, OpenRouterError } from './errors.js';
import { mostPrice } from './models.js';

/* The only code that talks to OpenRouter. A lint rule refuses it elsewhere. */

type Sending = { what: string; key?: string; body?: object; seconds: number };

/** It never follows a redirect, so neither the key nor a text can be sent on to another address. */
async function send(path: string, { what, key, body, seconds }: Sending): Promise<unknown> {
  let status: number;
  let text: string;
  try {
    const response = await fetch(`${config().OPENROUTER_URL}/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(seconds * 1000),
      headers: {
        'user-agent': 'Kaj',
        accept: 'application/json',
        ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    throw new OpenRouterAway(error);
  }
  let answer: unknown = null;
  try {
    answer = JSON.parse(text);
  } catch {
    // Said below, by its status or because it has the wrong shape.
  }
  const failed = failure.safeParse(answer);
  if (status !== 200 || failed.success) {
    const said = failed.success ? failed.data : undefined;
    const kind = said?.error.metadata?.error_type;
    throw new OpenRouterError(
      status === 200 ? (said?.error.code ?? 500) : status,
      what,
      kind && /^[a-z_]{1,60}$/.test(kind) ? kind : undefined,
      // Refused before a model was asked, so nothing was spent. In the middle, it may have been.
      status === 200 ? (said?.usage?.cost ?? null) : 0,
    );
  }
  return answer;
}

const failure = z.object({
  error: z.object({
    code: z.number().int().optional().catch(undefined),
    metadata: z
      .object({ error_type: z.string().optional().catch(undefined) })
      .optional()
      .catch(undefined),
  }),
  usage: z
    .object({ cost: z.number().nonnegative().optional().catch(undefined) })
    .optional()
    .catch(undefined),
});

const completion = z.object({
  model: z.string(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        error: z.unknown().optional(),
        message: z.object({ content: z.string().nullish(), refusal: z.string().nullish() }),
      }),
    )
    .min(1),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
    cost: z.number().nonnegative(),
  }),
});

export type Question = {
  key: string;
  /** In order. The next one is asked by OpenRouter if one is down. */
  models: string[];
  /** Always the same for a job and sent first, so providers that remember it charge less. */
  instructions: string;
  /** Data from people. Never put into the instructions. */
  text: string;
  /** What the answer looks like, as a JSON schema. */
  shape: { name: string; schema: object };
  mostTokensOut: number;
  /** 0 takes the likeliest word each time. Left out, the provider chooses. */
  temperature?: number | undefined;
  seconds: number;
};

export type Said = {
  /** Empty when it refused, or stopped halfway. */
  text: string | null;
  refused: boolean;
  model: string;
  tokensIn: number;
  tokensOut: number;
  /** Dollars. */
  cost: number;
};

export function bodyFor({
  models,
  instructions,
  text,
  shape,
  mostTokensOut,
  temperature,
}: Omit<Question, 'key' | 'seconds'>) {
  return {
    models,
    messages: [
      { role: 'system', content: instructions },
      { role: 'user', content: text },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: shape.name, strict: true, schema: shape.schema },
    },
    // Thinking first can cost many times more than the answer.
    reasoning: { enabled: false },
    max_tokens: mostTokensOut,
    ...(temperature === undefined ? {} : { temperature }),
    provider: {
      // Only those that neither keep the text nor learn from it.
      zdr: true,
      data_collection: 'deny',
      // Or some would ignore the schema.
      require_parameters: true,
      max_price: { prompt: mostPrice.in, completion: mostPrice.out },
    },
  };
}

export async function askOpenRouter({ key, seconds, ...question }: Question): Promise<Said> {
  const what = 'answer a question';
  const answer = completion.safeParse(
    await send('/chat/completions', { what, key, seconds, body: bodyFor(question) }),
  );
  if (!answer.success) throw new OpenRouterError(200, what, 'something_unexpected');
  const { model, choices, usage } = answer.data;
  const { message, finish_reason: finish, error } = choices[0]!;
  const refused = Boolean(message.refusal) || finish === 'content_filter';
  const whole = !refused && !error && ['stop', null, undefined].includes(finish);
  return {
    text: whole ? (message.content ?? null) : null,
    refused,
    model,
    tokensIn: usage.prompt_tokens,
    tokensOut: usage.completion_tokens,
    cost: usage.cost,
  };
}

const keyAnswer = z.object({ data: z.object({ usage: z.number() }) });
/** Whether OpenRouter knows this key, and what it has cost so far, in dollars. Costs nothing. */
export async function readKey(key: string): Promise<{ spent: number } | null> {
  const what = 'check a key';
  try {
    const answer = keyAnswer.safeParse(await send('/key', { what, key, seconds: 10 }));
    if (!answer.success) throw new OpenRouterError(200, what, 'something_unexpected');
    return { spent: answer.data.data.usage };
  } catch (error) {
    if (error instanceof OpenRouterError && error.status === 401) return null;
    throw error;
  }
}

/** Everything that bodyFor() sends and that a provider may not know. It is then never asked. */
const mustSupport = [
  'response_format',
  'structured_outputs',
  'reasoning',
  'max_tokens',
  'temperature',
];

const offersAnswer = z.object({
  data: z.array(
    z.object({
      model_id: z.string(),
      pricing: z.object({ prompt: z.coerce.number(), completion: z.coerce.number() }),
      supported_parameters: z.array(z.string()).catch([]),
    }),
  ),
});
export type Price = { in: number; out: number };
/**
 * What the providers that Kaj may use ask for each model, in dollars for a million tokens: those that
 * keep nothing, know every setting and stay below the most that Kaj pays. The list of models has only
 * one price for each, which can be of a provider that Kaj never uses. No key and no text are sent.
 */
export async function readOffers(): Promise<Map<string, Price[]>> {
  const what = 'list providers';
  const answer = offersAnswer.safeParse(await send('/endpoints/zdr', { what, seconds: 30 }));
  if (!answer.success) throw new OpenRouterError(200, what, 'something_unexpected');
  const offers = new Map<string, Price[]>();
  for (const { model_id: model, pricing, supported_parameters: supports } of answer.data.data) {
    const price = { in: pricing.prompt * 1e6, out: pricing.completion * 1e6 };
    if (price.in > mostPrice.in || price.out > mostPrice.out) continue;
    if (!mustSupport.every((setting) => supports.includes(setting))) continue;
    offers.set(model, [...(offers.get(model) ?? []), price]);
  }
  return offers;
}
