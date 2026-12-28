import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { withoutFiles } from '../src/services/ai/text.js';
import { eraseOldFiles } from '../src/services/files/attachments.js';
import { cleanName, typeOf } from '../src/services/files/kinds.js';
import { S3Error, s3Storage, signed } from '../src/services/files/s3.js';
import { partBytes } from '../src/services/files/shown.js';
import {
  fileStorage,
  tryStorage,
  useStorage,
  type Storage,
} from '../src/services/files/storage.js';
import { checkTicket } from '../src/services/ticket-check/patterns.js';
import { claudeOf } from './helpers/claude.js';
import { app, asOwner, createWorld, type Person, type World } from './helpers/world.js';

let world: World;
beforeAll(async () => {
  world = await createWorld();
});
afterEach(() => useStorage(undefined));

type File = { id: string; name: string; bytes: number; image: boolean; canDelete: boolean };
const png = (size = 100) => {
  const bytes = Buffer.alloc(size, 7);
  bytes.write('\x89PNG\r\n\x1a\n', 'latin1');
  return bytes;
};
const newIssue = async (fields: object = {}) =>
  (
    await world.developer
      .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'A task', ...fields })
      .expect(201)
  ).body as { key: string; attachments: File[] };
const begin = (name: string, bytes: number, issue: string | null, who: Person = world.developer) =>
  who.post(`${world.base}/projects/MED/attachments`, { name, bytes, issue });
const at = (id: string) => `${world.base}/attachments/${id}`;

/** Sends a whole file, as the web app does. The answer is that of the last part. */
async function attach(
  name: string,
  bytes: Uint8Array,
  issue: string | null,
  who = world.developer,
) {
  const started = await begin(name, bytes.length, issue, who).expect(201);
  const { id, parts } = started.body as { id: string; parts: number };
  for (let part = 1; ; part += 1) {
    const slice = bytes.subarray((part - 1) * partBytes, part * partBytes);
    const answer = await who.sendPart(`${at(id)}/parts/${part}`, slice);
    if (part === parts || answer.status !== 200) return { id, answer };
  }
}
const open = (id: string, query = '', who = world.developer) =>
  who
    .get(`${at(id)}/file${query}`)
    .buffer(true)
    .parse((res, done) => {
      const all: Buffer[] = [];
      res.on('data', (chunk: Buffer) => all.push(chunk));
      res.on('end', () => done(null, Buffer.concat(all)));
    });
const filesOf = async (key: string) =>
  (
    (await world.viewer.get(`${world.base}/issues/${key}`).expect(200)).body as {
      attachments: File[];
    }
  ).attachments;

describe('attaching a file', () => {
  it('takes a large screenshot in parts, and gives back the same bytes', async () => {
    const { key } = await newIssue();
    const picture = png(2 * partBytes + 12_345);
    const { id, answer } = await attach('Large.png', picture, key);
    expect(answer.body.attachment).toMatchObject({ id, image: true, bytes: picture.length });
    const { body, headers } = await open(id, '', world.viewer).expect(200);
    expect(
      createHash('sha256')
        .update(body as Buffer)
        .digest('hex'),
    ).toBe(createHash('sha256').update(picture).digest('hex'));
    expect(headers['content-type']).toBe('image/png');
    expect(headers['content-length']).toBe(String(picture.length));
  });

  it('is not seen by others until the last part is there', async () => {
    const { key } = await newIssue();
    const { body } = await begin('Two.png', partBytes + 1, key).expect(201);
    const send = (part: number, bytes: Uint8Array) =>
      world.developer.sendPart(`${at(body.id)}/parts/${part}`, bytes);
    await send(2, Buffer.from('x')).expect(409);
    expect((await send(1, png(partBytes)).expect(200)).body).toEqual({ attachment: null });
    expect(await filesOf(key)).toEqual([]);
    await open(body.id).expect(404);
    await open(body.id, '', world.manager).expect(404);
    // Cut off on the way.
    await send(2, Buffer.from('xx')).expect(400);
    await send(2, Buffer.from('x')).expect(200);
    // Its answer was lost, so it is sent again.
    expect((await send(2, Buffer.from('x')).expect(200)).body.attachment.id).toBe(body.id);
    expect(await filesOf(key)).toHaveLength(1);
    await send(3, Buffer.from('x')).expect(200);
    const history = await world.viewer.get(`${world.base}/issues/${key}/activity?show=history`);
    const added = (history.body.entries as { action: string }[]).filter(
      ({ action }) => action === 'attachment.added',
    );
    expect(added).toHaveLength(1);
  });

  it('is added once when its last part arrives twice at the same time', async () => {
    const { key } = await newIssue();
    const { body } = await begin('a.txt', 5, key).expect(201);
    const send = () => world.developer.sendPart(`${at(body.id)}/parts/1`, 'Hello');
    const answers = await Promise.all([send(), send(), send()]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200]);
    const [added] = await asOwner<{ n: string }>(
      `select count(*) n from activity where action = 'attachment.added' and new_value ->> 'attachmentId' = $1`,
      [body.id],
    );
    expect(added!.n).toBe('1');
  });

  it('can never be changed once it is there', async () => {
    const { id } = await attach('a.txt', Buffer.from('first'), (await newIssue()).key);
    await world.developer.sendPart(`${at(id)}/parts/1`, 'other').expect(200);
    expect(String((await open(id).expect(200)).body)).toBe('first');
  });

  it('refuses what is too large, empty, or not of an allowed kind', async () => {
    const { key } = await newIssue();
    const large = await begin('film.mp4', 50_000_001, key).expect(413);
    expect(large.body.error.message).toBe('A file can have 50 MB at most.');
    await begin('empty.txt', 0, key).expect(400);
    for (const name of ['setup.exe', 'run.bat', 'app.jar', 'macro.docm', 'none', 'page.html.scr']) {
      expect((await begin(name, 5, key).expect(415)).body.error.code).toBe('file_type');
    }
    await world.developer
      .sendPart(`${at('00000000-0000-4000-8000-000000000000')}/parts/1`, 'x')
      .expect(404);
  });

  it('refuses a program that calls itself a picture', async () => {
    const { key } = await newIssue();
    const { answer } = await attach('cat.png', Buffer.from('MZ\x90\0\x03\0\0\0'), key);
    expect(answer.status).toBe(415);
    expect(answer.body.error.message).toBe(
      "This isn't really a .png file, so Kaj doesn't take it.",
    );
    expect(await filesOf(key)).toEqual([]);
  });

  it('keeps odd names, without what could mislead', async () => {
    const { key } = await newIssue();
    const names = {
      'Screenshot 2026-12-28 at 3.04.05\u202fPM.png': 'Screenshot 2026-12-28 at 3.04.05 PM.png',
      'রিপোর্ট ডিসেম্বর.png': 'রিপোর্ট ডিসেম্বর.png'.normalize('NFC'),
      'a"b; filename=x [1](2).png': 'a"b; filename=x [1](2).png',
      '../../etc/passwd.png': 'passwd.png',
      'C:\\Users\\me\\cat.png': 'cat.png',
      'bill\u202Egnp.exe.png': 'billgnp.exe.png',
      '💥 crash.png': '💥 crash.png',
    };
    for (const [given, kept] of Object.entries(names)) {
      const { id, answer } = await attach(given, png(), key);
      expect(answer.body.attachment.name).toBe(kept);
      const { headers } = await open(id, '?download=1').expect(200);
      expect(headers['content-disposition']).toMatch(/^attachment; filename=/);
      expect(headers['content-disposition']).not.toMatch(/[\r\n]/);
    }
    expect((await filesOf(key)).map((file) => file.name)).toEqual(Object.values(names));
  });

  it('is refused on an archived issue, and with a storage that is not set up', async () => {
    const { key } = await newIssue();
    const { id } = await attach('a.txt', Buffer.from('text'), key);
    await world.developer.post(`${world.base}/issues/${key}/archive`).expect(200);
    await begin('b.txt', 5, key).expect(409);
    await world.developer.delete(at(id)).expect(409);
    await open(id).expect(200);
    useStorage(null);
    expect((await world.admin.get(`${world.base}/`).expect(200)).body.mostFileBytes).toBeNull();
    const { body } = await begin('b.txt', 5, (await newIssue()).key).expect(409);
    expect(body.error.code).toBe('files_off');
  });
});

describe('opening a file', () => {
  it.each([
    ['page.html', '<script>alert(1)</script>'],
    ['drawing.svg', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'],
    ['data.xml', '<?xml version="1.0"?><x/>'],
    ['brief.pdf', '%PDF-1.7 x'],
  ])('never lets %s run as a page of Kaj', async (name, text) => {
    const { id } = await attach(name, Buffer.from(text), (await newIssue()).key);
    const { headers } = await open(id).expect(200);
    expect(headers['content-type']).toBe('application/octet-stream');
    expect(headers['content-disposition']).toContain('attachment');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['content-security-policy']).toContain('sandbox');
  });

  it('asks each time whether the person may still see it', async () => {
    const { id } = await attach('a.png', png(), (await newIssue()).key);
    const first = await open(id, '', world.viewer).expect(200);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    const again = () =>
      world.viewer.get(`${at(id)}/file`).set('if-none-match', first.headers.etag as string);
    await again().expect(304);
    await world.developer.delete(at(id)).expect(204);
    await again().expect(404);
  });

  it('says so in words when the storage fails, and never as a file', async () => {
    const { id } = await attach('a.png', png(), (await newIssue()).key);
    useStorage({ ...fileStorage()!, read: () => Promise.reject(new S3Error('S3 answered 403')) });
    const { body, headers } = await world.viewer.get(`${at(id)}/file`).expect(500);
    expect(body.error.code).toBe('server_error');
    expect(headers['content-disposition']).toBeUndefined();
    expect(headers['content-type']).toContain('application/json');
  });

  it('cuts off a file that fails halfway, so it is never taken for whole', async () => {
    const { id } = await attach('a.png', png(partBytes + 5), (await newIssue()).key);
    const real = fileStorage()!;
    useStorage({
      ...real,
      read: (key) => (key.endsWith('/2') ? Promise.reject(new S3Error('gone')) : real.read(key)),
    });
    await expect(open(id)).rejects.toThrow();
  });
});

describe('while an issue is being written', () => {
  it('goes with the new issue, and only the person who added it can use or see it', async () => {
    const { id } = await attach('shot.png', png(), null);
    await open(id).expect(200);
    await open(id, '', world.manager).expect(404);
    await world.manager.delete(at(id)).expect(404);
    const create = (who: Person, attachments: string[]) =>
      who.post(`${world.base}/issues`, {
        project: 'MED',
        type: 'bug',
        title: 'With a picture',
        description: `![shot.png](kajfile:${id})`,
        attachments,
      });
    await create(world.manager, [id]).expect(400);
    const { body } = await create(world.developer, [id, id]).expect(201);
    expect(body.attachments).toMatchObject([{ id, name: 'shot.png' }]);
    await open(id, '', world.viewer).expect(200);
    // It has its issue now.
    await create(world.developer, [id]).expect(400);
  });

  it('refuses the whole issue when a file is gone', async () => {
    const { id } = await attach('shot.png', png(), null);
    await world.developer.delete(at(id)).expect(204);
    const before = await asOwner('select count(*) n from issues where project_id = $1', [
      world.projectId,
    ]);
    await world.developer
      .post(`${world.base}/issues`, { project: 'MED', type: 'bug', title: 'x', attachments: [id] })
      .expect(400);
    expect(
      await asOwner('select count(*) n from issues where project_id = $1', [world.projectId]),
    ).toEqual(before);
  });
});

describe('deleting a file', () => {
  it('is for the person who added it and for project managers', async () => {
    const { key } = await newIssue();
    const mine = await attach('mine.txt', Buffer.from('text'), key);
    const theirs = await attach('theirs.txt', Buffer.from('text'), key, world.manager);
    const { body } = await world.developer.get(`${world.base}/issues/${key}`).expect(200);
    expect((body.attachments as File[]).map((file) => file.canDelete)).toEqual([true, false]);
    await world.developer.delete(at(theirs.id)).expect(403);
    await world.developer.delete(at(mine.id)).expect(204);
    await world.manager.delete(at(theirs.id)).expect(204);
    await world.manager.delete(at(theirs.id)).expect(404);
    await open(mine.id).expect(404);
    expect(await filesOf(key)).toEqual([]);
    const history = await world.viewer.get(`${world.base}/issues/${key}/activity?show=history`);
    expect(
      (history.body.entries as { action: string; oldValue: unknown }[]).filter(
        ({ action }) => action === 'attachment.removed',
      ),
    ).toHaveLength(2);
  });

  it('erases the bytes 30 days later, and those of files nobody finished after 7', async () => {
    const kept = new Map<string, Uint8Array>();
    const memory: Storage = {
      put: (key, bytes) => Promise.resolve(void kept.set(key, bytes)),
      read: (key) => Promise.resolve(kept.get(key)!),
      remove: (key) => Promise.resolve(void kept.delete(key)),
    };
    useStorage(memory);
    const { key } = await newIssue();
    const stays = await attach('stays.png', png(partBytes + 1), key);
    const removed = await attach('removed.png', png(partBytes + 1), key);
    const recent = await attach('recent.png', png(), key);
    const unused = await attach('unused.png', png(), null);
    for (const { id } of [removed, recent]) await world.developer.delete(at(id)).expect(204);
    await asOwner(`update attachments set removed_at = now() - interval '31 days' where id = $1`, [
      removed.id,
    ]);
    await asOwner(
      `update attachments set created_at = now() - interval '8 days' where id = any($1)`,
      [[unused.id, stays.id]],
    );
    await eraseOldFiles();
    const left = new Set([...kept.keys()].map((name) => name.split('/')[1]));
    expect(left).toEqual(new Set([stays.id, recent.id]));
    const rows = await asOwner<{ id: string }>('select id from attachments where id = any($1)', [
      [stays.id, removed.id, recent.id, unused.id],
    ]);
    expect(new Set(rows.map((row) => row.id))).toEqual(left);
  });
});

describe('what others read', () => {
  it('Claude is told about the files, and can not open or delete them', async () => {
    const { key } = await newIssue();
    const claude = await claudeOf(world.developer, world);
    expect((await claude.use('get_issue', { key })).data).not.toHaveProperty('attachments');
    const { id } = await attach('brief.pdf', Buffer.from('%PDF-1.7'), key);
    expect((await claude.use('get_issue', { key })).data).toMatchObject({
      attachments: [{ name: 'brief.pdf', bytes: 8, by: 'Developer', in_text: `kajfile:${id}` }],
    });
    await request(app)
      .get(`/api/v1${at(id)}/file`)
      .set('authorization', 'Bearer kaj_x')
      .expect(401);
  });

  it('the ticket check and AI read a description without the references', () => {
    const file = 'kajfile:0f8fad5b-d9cb-469f-a165-70867728950e';
    expect(withoutFiles(`See ![a \\] b.png](${file}) and [the brief](${file}).`)).toBe(
      'See  and the brief.',
    );
    const only = checkTicket({ type: 'task', title: 'Fix it', description: `![shot](${file})` });
    expect(only?.[0]?.kind).toBe('short');
  });
});

describe('kinds of files', () => {
  const bytes = (text: string) => Buffer.from(text, 'latin1');
  it.each([
    ['photo.jpg', 'RIFF\0\0\0\0WEBPVP8 ', 'image/webp'],
    ['photo.JPG', '\xff\xd8\xff\xe0', 'image/jpeg'],
    ['plan.docx', 'PK\x03\x04', 'application/zip'],
    ['export.xls', '<table><tr><td>1</td></tr></table>', 'application/octet-stream'],
    ['clip.mov', '\0\0\0\x14ftypqt  ', 'video/mp4'],
    ['notes.txt', 'caf\xe9', 'text/plain'],
    ['notes.txt', '\xff\xfeH\0i\0', 'text/plain'],
    ['notes.txt', 'MZ\x90\0\x03', null],
    ['notes.txt', 'PK\x03\x04', null],
    ['brief.pdf', '<html>', null],
    ['photo.png', '<svg onload="x">', null],
    ['clip.mp4', '\x7fELF', null],
  ])('%s with %j is %s', (name, start, type) => {
    expect(typeOf(name, bytes(start))).toBe(type);
  });

  it('shortens a long name and keeps its ending', () => {
    const name = cleanName(`${'ক'.repeat(400)}.docx`);
    expect([...name]).toHaveLength(200);
    expect(name.endsWith('….docx')).toBe(true);
  });
});

describe('S3', () => {
  const settings = {
    bucket: 'kaj-files',
    region: 'us-east-1',
    keyId: 'AKIAIOSFODNN7EXAMPLE',
    secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  };

  it('signs as Amazon does, with the example in its documentation', () => {
    const { authorization } = signed(
      settings,
      {
        method: 'GET',
        url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
        headers: { range: 'bytes=0-9' },
      },
      new Date('2013-05-24T00:00:00Z'),
    );
    expect(authorization).toContain(
      'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });

  let server: Server;
  const seen: { method: string; url: string }[] = [];
  const kept = new Map<string, Buffer>();
  let failures = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      const all: Buffer[] = [];
      req.on('data', (chunk: Buffer) => all.push(chunk));
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url! });
        if (failures > 0) {
          failures -= 1;
          return res.writeHead(503).end();
        }
        if (!req.headers.authorization?.includes(settings.keyId)) {
          return res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
        }
        if (req.method === 'PUT') kept.set(req.url!, Buffer.concat(all));
        if (req.method === 'DELETE') kept.delete(req.url!);
        const file = kept.get(req.url!);
        if (req.method === 'GET' && !file) {
          return res
            .writeHead(404)
            .end('<Error><Code>NoSuchKey</Code><Key>secret name</Key></Error>');
        }
        res.writeHead(req.method === 'DELETE' ? 204 : 200).end(file);
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });
  afterAll(() => server.close());
  const storage = (keyId = settings.keyId) =>
    s3Storage({
      ...settings,
      keyId,
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    });

  it('writes, reads and removes, and tries again after a hiccup', async () => {
    failures = 2;
    await tryStorage(storage());
    expect(seen.map(({ method }) => method)).toEqual(['PUT', 'PUT', 'PUT', 'GET', 'DELETE']);
    expect(seen[0]!.url).toMatch(/^\/kaj-files\/check\/[0-9a-f-]+\/1$/);
    expect(kept.size).toBe(0);
  });

  it('says what S3 answered, and nothing about the file', async () => {
    await expect(storage().read('a/b/1')).rejects.toThrow(/^S3 answered 404 NoSuchKey$/);
    await expect(storage('someone-else').put('a/b/1', png())).rejects.toThrow(
      /^S3 answered 403 AccessDenied$/,
    );
  });

  it('is the place for attachments once it is set', async () => {
    useStorage(storage());
    const { id } = await attach('shot.png', png(partBytes + 9), (await newIssue()).key);
    expect([...kept.keys()]).toEqual(
      [1, 2].map((n) => `/kaj-files/${world.workspaceId}/${id}/${n}`),
    );
    expect((await open(id).expect(200)).body).toHaveLength(partBytes + 9);
  });
});
