import { createServer, type Server } from 'node:http';

/* A stand-in for OpenRouter. The tests here use it, and so do the web app's browser tests. No test spends money. */

export type Body = {
  models: string[];
  messages: { role: string; content: string }[];
  response_format: { json_schema: { name: string; strict: boolean; schema: object } };
  max_tokens: number;
  provider: { max_price: { prompt: number; completion: number } };
};
/** What a model says: its text, or an answer made by hand. */
export type Says =
  | string
  | {
      status?: number;
      body?: unknown;
      /** Milliseconds to wait before answering, or a promise to wait for. */
      after?: number | Promise<unknown>;
      text?: string;
      finish?: string;
      refusal?: string;
      model?: string;
      cost?: number;
    };
/** By the job, such as "write". n is 1 for the first question. */
export type Reply = (body: Body, n: number) => Says;

const everySetting = [
  'response_format',
  'structured_outputs',
  'reasoning',
  'max_tokens',
  'temperature',
];
export const goodKey = 'sk-or-v1-test-only-0123456789abcdef';

/** It refuses what Kaj must never send: a question without the settings that keep the text private. */
function missing(body: object & { provider?: object }) {
  const provider = (body.provider ?? {}) as Record<string, unknown>;
  const format = ('response_format' in body ? body.response_format : {}) as {
    json_schema?: { strict?: boolean };
  };
  const reasoning = ('reasoning' in body ? body.reasoning : {}) as { enabled?: boolean };
  return [
    provider.zdr !== true && 'zdr',
    provider.data_collection !== 'deny' && 'data_collection',
    provider.require_parameters !== true && 'require_parameters',
    !provider.max_price && 'max_price',
    !format.json_schema?.strict && 'a strict schema',
    reasoning.enabled !== false && 'no reasoning',
    !('max_tokens' in body) && 'max_tokens',
    // An address of a person or a site would tell who asks.
    ('user' in body || 'metadata' in body) && 'nobody’s name',
  ].filter(Boolean);
}

export async function startFakeOpenRouter(first: Reply = () => '{}') {
  const asked: { path: string; key: string | undefined; body: Body | null }[] = [];
  const state = {
    reply: first,
    /** Dollars, as OpenRouter would report for the key. */
    spent: 0,
    /** Answers everything with this status, as if it were down. */
    down: null as number | null,
    /** What providers that keep nothing ask, in dollars for a million tokens. */
    offers: [] as { model: string; in: number; out: number; supports?: string[] }[],
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    const refuse = (status: number, type?: string) =>
      send(status, {
        error: { code: status, message: 'No', metadata: type ? { error_type: type } : {} },
      });
    const answer = async () => {
      const path = req.url!;
      const key = req.headers.authorization?.replace('Bearer ', '');
      const sent = Buffer.concat(chunks).toString();
      const body = sent ? (JSON.parse(sent) as Body) : null;
      asked.push({ path, key, body });
      if (state.down !== null) return refuse(state.down);
      if (path === '/api/v1/endpoints/zdr') {
        return send(200, {
          data: state.offers.map(({ model, supports = everySetting, ...price }) => ({
            model_id: model,
            pricing: { prompt: String(price.in / 1e6), completion: String(price.out / 1e6) },
            supported_parameters: supports,
          })),
        });
      }
      if (key !== goodKey) return refuse(401);
      if (path === '/api/v1/key') return send(200, { data: { usage: state.spent, limit: 2 } });
      if (path !== '/api/v1/chat/completions' || !body) return refuse(404);
      const wrong = missing(body);
      if (wrong.length > 0) return send(400, { error: { code: 400, message: wrong.join(', ') } });
      const n = asked.filter((one) => one.path === path).length;
      const said = state.reply(body, n);
      const { after, ...says } = typeof said === 'string' ? { text: said } : { ...said };
      if (typeof after === 'number') await new Promise((done) => setTimeout(done, after));
      else await after;
      if (says.status && says.status !== 200) return send(says.status, says.body);
      if (says.body !== undefined) return send(200, says.body);
      const [tokensIn, tokensOut] = [Math.ceil(sent.length / 4), 40];
      const cost = says.cost ?? (tokensIn * 0.02 + tokensOut * 0.1) / 1e6;
      state.spent += cost;
      return send(200, {
        id: 'gen-test',
        model: says.model ?? body.models[0],
        choices: [
          {
            finish_reason: says.finish ?? 'stop',
            message: { role: 'assistant', content: says.text ?? null, refusal: says.refusal },
          },
        ],
        usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, cost },
      });
    };
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => void answer().catch(() => res.destroy()));
  });
  await new Promise<void>((resolve, reject) => {
    // Without this, a port that is taken would leave every test waiting until it times out.
    server.once('error', reject);
    server.listen(Number(new URL(process.env.OPENROUTER_URL!).port), '127.0.0.1', resolve);
  });
  server.unref();
  return {
    state,
    asked,
    questions: () => asked.filter((one) => one.path.endsWith('/chat/completions')),
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
export type FakeOpenRouter = Awaited<ReturnType<typeof startFakeOpenRouter>>;
