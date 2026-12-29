import { createServer, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendBySmtp } from '../src/services/mail.js';

/* A mail server that takes the connection and never answers must not hold a request
   past the proxy's 60 seconds (KDEV-89). */

describe('a mail server that never answers', () => {
  let server: Server;
  let port: number;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    server = createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  it('fails within the deadline', async () => {
    const started = Date.now();
    await expect(
      sendBySmtp(
        `smtp://127.0.0.1:${port}`,
        { from: 'kaj@example.com', to: 'ana@example.com', subject: 'Hi', text: 'Hi' },
        1_000,
      ),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
