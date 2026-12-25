import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import request from 'supertest';
import { app } from './world.js';

export type Asked = { method: string; path: string; headers: IncomingMessage['headers'] };
type Answer = {
  status?: number;
  body?: unknown;
  /** Sent as it is, in place of body. */
  text?: string;
  headers?: Record<string, string>;
};

/** A stand-in for GitHub's API, at the address in the settings. The test decides every answer. */
export async function standInForGithub(answer: (asked: Asked) => Answer) {
  const asked: Asked[] = [];
  const server: Server = createServer((req, res) => {
    const one = { method: req.method!, path: req.url!, headers: req.headers };
    asked.push(one);
    const { status = 200, body = {}, text, headers = {} } = answer(one);
    res.writeHead(status, {
      'content-type': 'application/json',
      // Or a later stand-in would be sent to a connection that is gone.
      connection: 'close',
      ...headers,
    });
    res.end(text ?? JSON.stringify(body));
  });
  const { port } = new URL(process.env.GITHUB_API_URL!);
  await new Promise<void>((resolve) => server.listen(Number(port), '127.0.0.1', resolve));
  return {
    asked,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const signatureOf = (body: string | Buffer, secret = process.env.GITHUB_WEBHOOK_SECRET!) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

type Sending = { delivery?: string; signature?: string | null; type?: string; body?: string };

/** Sends a message the way GitHub does. */
export function deliver(event: string, message: object, sending: Sending = {}) {
  const body = sending.body ?? JSON.stringify(message);
  const signature = sending.signature === undefined ? signatureOf(body) : sending.signature;
  const post = request(app)
    .post('/api/webhooks/github')
    .set('content-type', sending.type ?? 'application/json')
    .set('user-agent', 'GitHub-Hookshot/test')
    .set('x-github-event', event)
    .set('x-github-delivery', sending.delivery ?? randomUUID());
  if (signature !== null) post.set('x-hub-signature-256', signature);
  return post.send(body);
}
