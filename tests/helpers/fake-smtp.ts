import { createServer, type Socket } from 'node:net';
import { serviceAt } from '../../src/services/mail.js';

type Behaviour = 'works' | 'silent' | 'refuses login' | 'refuses address';

/** A mail server on this computer. It knows just enough of SMTP to take an email, or to refuse it. */
export async function fakeSmtp(host: 'localhost' | '127.0.0.1') {
  const sockets = new Set<Socket>();
  const state = { behaviour: 'works' as Behaviour, asked: 0, received: [] as string[] };
  const server = createServer((socket) => {
    state.asked += 1;
    sockets.add(socket);
    socket.on('error', () => undefined).on('close', () => sockets.delete(socket));
    if (state.behaviour === 'silent') return;
    let body: string | null = null;
    let waiting = '';
    const say = (line: string) => socket.write(`${line}\r\n`);
    const answer = (line: string) => {
      if (body !== null) {
        if (line !== '.') body += `${line}\n`;
        else {
          state.received.push(body);
          body = null;
          say('250 taken');
        }
      } else if (/^EHLO/i.test(line)) socket.write('250-fake\r\n250 AUTH PLAIN\r\n');
      else if (/^AUTH/i.test(line)) {
        say(state.behaviour === 'refuses login' ? '535 no, ana@example.com' : '235 yes');
      } else if (/^RCPT/i.test(line)) {
        say(state.behaviour === 'refuses address' ? '550 no such ana@example.com' : '250 yes');
      } else if (/^DATA/i.test(line)) {
        body = '';
        say('354 go on');
      } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
      else say('250 yes');
    };
    say('220 fake');
    socket.on('data', (data) => {
      const lines = (waiting + data.toString('utf8')).split('\r\n');
      waiting = lines.pop()!;
      lines.forEach(answer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const url = `smtp://kaj:SECRET@${host}:${port}`;
  return Object.assign(state, {
    url,
    service: serviceAt(url),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}
export type FakeSmtp = Awaited<ReturnType<typeof fakeSmtp>>;
