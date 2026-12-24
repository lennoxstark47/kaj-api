import request from 'supertest';
import { app, newAccessToken, type Person, type World } from './world.js';

type Answer = {
  status: number;
  headers: Record<string, string>;
  /** The structured answer of a tool that worked. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
  /** The message of a tool that refused, or of an error before it ran. */
  error: string | undefined;
};

/** Sends one message the way Claude Code does, on the 2026-07-28 revision. */
export function send(token: string | undefined, method: string, params: object = {}) {
  const { name } = params as { name?: string };
  const post = request(app)
    .post('/mcp')
    .set('accept', 'application/json, text/event-stream')
    .set('mcp-protocol-version', '2026-07-28')
    .set('mcp-method', method);
  if (name) post.set('mcp-name', name);
  if (token) post.set('authorization', `Bearer ${token}`);
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  return post.send({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta } });
}

export async function useTool(token: string, name: string, input: object = {}): Promise<Answer> {
  const response = await send(token, 'tools/call', { name, arguments: input });
  const { result, error, error_description } = response.body;
  const refused = result?.isError ? result.content[0].text : (error?.message ?? error_description);
  return {
    status: response.status,
    headers: response.headers,
    data: result?.isError ? undefined : result?.structuredContent,
    error: refused,
  };
}

/** Claude with a new token of this person. */
export async function claudeOf(person: Person, world: World, canChange = true) {
  const { id, token } = await newAccessToken(person, world, canChange);
  return {
    id,
    token,
    use: (name: string, input: object = {}) => useTool(token, name, input),
    /** Fails the test if the tool refuses. */
    ok: async (name: string, input: object = {}) => {
      const answer = await useTool(token, name, input);
      if (answer.error !== undefined) throw new Error(`${name}: ${answer.error}`);
      return answer.data;
    },
  };
}
