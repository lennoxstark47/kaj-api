import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { countHeld, forget, heldBy, hold } from '../src/services/documents/held.js';
import { apart, readApart, readDocument } from '../src/services/documents/reading.js';
import type { Block } from '../src/services/documents/read/shape.js';
import type { Ctx } from '../src/services/context.js';
import { bytesOf, makePdf, makeWord } from './helpers/documents.js';

const shown = (blocks: Block[]) =>
  blocks.map((block) => {
    const at = block.page === null ? '' : ` p${block.page}`;
    if (block.kind === 'row') return `row${at}: ${block.cells.join(' | ')}`;
    const which = block.kind === 'heading' ? block.level : block.kind === 'item' ? block.depth : '';
    return `${block.kind}${which}${at}: ${block.text}`;
  });
const whyNot = async (name: string, bytes: Uint8Array) => {
  const error: unknown = await readDocument(name, bytes).then(
    () => new Error('It was read'),
    (reason: unknown) => reason,
  );
  return (error as Error).message;
};

describe('reading files', () => {
  it('reads Markdown with its headings, lists and tables', async () => {
    const read = await readDocument(
      'Kickoff.md',
      strToU8(
        [
          '---',
          'author: someone',
          '---',
          '# Kickoff',
          'We talked about **booking**,',
          'and [the site](https://example.com).',
          '',
          '## Next',
          '- [ ] Show free times',
          '  - for each `doctor_id`',
          '- [x] Buy a domain',
          '',
          '| Task | Points |',
          '|---|---:|',
          '| Cancel a visit | 3 |',
          '',
          '```',
          'must not be read',
          '```',
          'রোগী অনলাইনে বুক করবে।',
        ].join('\n'),
      ),
    );
    expect(read).toMatchObject({ kind: 'markdown', pages: 1, paged: false, empty: [] });
    expect(shown(read.blocks)).toEqual([
      'heading1: Kickoff',
      'text: We talked about booking, and the site.',
      'heading2: Next',
      'item0: Show free times',
      'item1: for each `doctor_id`',
      'item0: Buy a domain',
      'row: Task | Points',
      'row: Cancel a visit | 3',
      'text: রোগী অনলাইনে বুক করবে।',
    ]);
    expect(read.blocks.flatMap((block) => ('done' in block ? [block.done] : []))).toEqual([
      false,
      true,
    ]);
  });

  it('reads plain text in the encodings that programs write', async () => {
    const text = 'BOOKING\n\n• Patients book a visit – online\n1) Doctors see their day\n';
    const wanted = [
      'heading7: BOOKING',
      'item0: Patients book a visit – online',
      'item0: Doctors see their day',
    ];
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    for (const bytes of [strToU8(text), new Uint8Array(utf16)]) {
      expect(shown((await readDocument('a.txt', bytes)).blocks)).toEqual(wanted);
    }
    // A dash and a bullet as Windows wrote them before UTF-8.
    const old = bytesOf(text.replace('•', '\u0095').replace('–', '\u0096'));
    expect(shown((await readDocument('a.TXT', old)).blocks)).toEqual(wanted);
  });

  it('reads Word files with the pages that Word saw', async () => {
    const read = await readDocument(
      'Rules.docx',
      makeWord([
        { heading: 1, text: 'Appointment rules' },
        { text: 'Doctors & nurses use them.' },
        { page: true },
        { heading: 2, text: 'Cancelling' },
        { item: 'Patients cancel up to 24 hours before' },
        { item: 'also by phone', depth: 1 },
        {
          rows: [
            ['Visit', 'Minutes'],
            ['First', '30'],
          ],
        },
        { page: true },
        { text: 'Days off', bold: true },
        { text: 'A doctor marks days off.' },
        // Deleted while changes were being tracked, and a text box that is written twice.
        { xml: '<w:p><w:del><w:r><w:t>Old rule</w:t></w:r></w:del></w:p>' },
        {
          xml: '<w:p><w:r><mc:AlternateContent xmlns:mc="m"><mc:Choice><w:p><w:r><w:t>In a box</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>In a box</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></w:r></w:p>',
        },
      ]),
    );
    expect(read).toMatchObject({ kind: 'word', pages: 3, paged: true });
    expect(shown(read.blocks)).toEqual([
      'heading1 p1: Appointment rules',
      'text p1: Doctors & nurses use them.',
      'heading2 p2: Cancelling',
      'item0 p2: Patients cancel up to 24 hours before',
      'item1 p2: also by phone',
      'row p2: Visit | Minutes',
      'row p2: First | 30',
      'heading8 p3: Days off',
      'text p3: A doctor marks days off.',
      'text p3: In a box',
    ]);
  });

  it('says nothing about pages when a Word file doesn’t', async () => {
    const read = await readDocument('a.docx', makeWord([{ text: 'One page or two' }]));
    expect(read).toMatchObject({ pages: 1, paged: false, blocks: [{ page: null }] });
  });

  it('reads a PDF from where its letters stand', async () => {
    const page = (n: number, words: Parameters<typeof makePdf>[0][number]) => [
      { text: 'Clinic booking brief', x: 60, y: 800, size: 8 },
      ...words,
      { text: `Page ${n} of 3`, x: 480, y: 30, size: 8 },
    ];
    const read = await readDocument(
      'Brief.pdf',
      makePdf([
        page(1, [
          { text: '1. Booking', x: 60, y: 740, size: 16 },
          {
            text: 'A patient must be able to book a visit online, by day and by night, and then gets',
            x: 60,
            y: 710,
          },
          { text: 'an answer at once.', x: 60, y: 696 },
          { text: '\u0095 Show free times', x: 78, y: 670 },
          {
            text: '\u0095 Stop two patients taking the same time, even when both of them press',
            x: 78,
            y: 656,
          },
          { text: 'the button together', x: 88, y: 642 },
        ]),
        page(2, [
          { text: 'Visit', x: 60, y: 740 },
          { text: 'Minutes', x: 300, y: 740 },
          { text: 'First visit', x: 60, y: 715 },
          { text: 'with a doctor', x: 60, y: 701 },
          { text: '30', x: 300, y: 715 },
          {
            text: 'Every other visit is shorter, and the doctor may change how long it takes when',
            x: 60,
            y: 660,
          },
        ]),
        page(3, [{ text: 'the patient is old.', x: 60, y: 740 }]),
      ]),
    );
    expect(read).toMatchObject({ kind: 'pdf', pages: 3, paged: true, empty: [] });
    expect(shown(read.blocks)).toEqual([
      'heading1 p1: 1. Booking',
      'text p1: A patient must be able to book a visit online, by day and by night, and then gets an answer at once.',
      'item0 p1: Show free times',
      'item0 p1: Stop two patients taking the same time, even when both of them press the button together',
      'row p2: Visit | Minutes',
      'row p2: First visit with a doctor | 30',
      'text p2: Every other visit is shorter, and the doctor may change how long it takes when the patient is old.',
    ]);
  });
});

/* What real tenders look like inside, found with public ones. The words here are invented. */
describe('how programs write a PDF', () => {
  /** Words beside each other, as far apart as given. A letter is about 5.5 wide here. */
  const spread = (y: number, words: string[], xs: number[]) =>
    words.map((text, index) => ({ text, x: xs[index]!, y }));
  const body = Array.from({ length: 6 }, (_, n) => ({
    text: `Members of the club can book a boat for a morning or for a whole day, line ${n}.`,
    x: 72,
    y: 300 - n * 40,
  }));
  const blocksOf = async (words: { text: string; x: number; y: number; size?: number }[]) =>
    shown((await readDocument('Tender.pdf', makePdf([[...words, ...body]]))).blocks);

  it('keeps the sign of a list, or its number, with the words that stand apart from it', async () => {
    const blocks = await blocksOf([
      ...spread(700, ['\u0095', 'Boat reservations'], [72, 100]),
      ...spread(684, ['\u0095', 'Weather warnings'], [72, 100]),
      ...spread(650, ['1.', 'Members sign in'], [72, 100]),
      ...spread(634, ['2.', 'Members pay a deposit'], [72, 100]),
    ]);
    expect(blocks.slice(0, 4)).toEqual([
      'item0 p1: Boat reservations',
      'item0 p1: Weather warnings',
      'item0 p1: Members sign in',
      'item0 p1: Members pay a deposit',
    ]);
  });

  it('still reads a table with numbers in front as a table', async () => {
    const blocks = await blocksOf([
      ...spread(700, ['1', 'Rowing boat', '20 euros'], [72, 120, 300]),
      ...spread(680, ['2', 'Sailing boat', '45 euros'], [72, 120, 300]),
    ]);
    expect(blocks.slice(0, 2)).toEqual([
      'row p1: 1 | Rowing boat | 20 euros',
      'row p1: 2 | Sailing boat | 45 euros',
    ]);
  });

  it('reads a line that was stretched to both sides as one line', async () => {
    const words = ['Every', 'member', 'should', 'see', 'the', 'weather'];
    const widths = [28.7, 41.5, 34.8, 18.3, 15.3, 40.9];
    let x = 72;
    const xs = widths.map((width) => {
      const at = x;
      x += width + 14;
      return at;
    });
    const [first] = await blocksOf(spread(700, words, xs));
    expect(first).toBe('text p1: Every member should see the weather');
  });

  it('puts centred lines of a cell together', async () => {
    const blocks = await blocksOf([
      ...spread(693, ['4', 'Permit for a guest'], [72, 120]),
      { text: 'boat', x: 153, y: 680 },
      ...spread(686, ['Harbour office'], [300]),
    ]);
    expect(blocks[0]).toBe('row p1: 4 | Permit for a guest boat | Harbour office');
  });

  it('knows headings in capitals, also with their number apart', async () => {
    const blocks = await blocksOf([
      ...spread(720, ['IV.', 'SCOPE OF WORK'], [72, 108]),
      { text: 'B. RULES FOR BIDDERS', x: 72, y: 690 },
      { text: 'NOTE', x: 72, y: 660 },
    ]);
    expect(blocks.slice(0, 3)).toEqual([
      'heading1 p1: IV. SCOPE OF WORK',
      'heading2 p1: B. RULES FOR BIDDERS',
      'text p1: NOTE',
    ]);
  });
});

describe('files that can’t be read', () => {
  const words = [[{ text: 'Patients must be able to book a visit online', x: 60, y: 700 }]];

  it('explains a broken file', async () => {
    const pdf = makePdf(words);
    expect(await whyNot('a.pdf', bytesOf('%PDF-1.7\nnothing that a PDF needs'))).toBe(
      'Kaj can’t read a.pdf. It may be damaged. Open it and save it again.',
    );
    expect(await whyNot('a.pdf', pdf.slice(0, 200))).toMatch(/damaged/);
    const word = makeWord([{ text: 'Hello' }]);
    expect(await whyNot('a.docx', word.slice(0, word.length / 2))).toMatch(/damaged/);
    expect(await whyNot('a.docx', makeWord([{ xml: '<w:p><w:r></w:p>' }]))).toMatch(/damaged/);
    // Another kind of Office file with the ending of a Word file.
    expect(await whyNot('a.docx', zipSync({ 'xl/workbook.xml': strToU8('<x/>') }))).toMatch(
      /damaged/,
    );
  });

  it('explains a name that promises something else', async () => {
    const picture = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
    expect(await whyNot('photo.pdf', picture)).toBe(
      'photo.pdf isn’t a PDF, whatever its name says. Open it, save it again, then choose that.',
    );
    expect(await whyNot('brief.md', makePdf(words))).toMatch(/isn’t a Markdown file/);
    expect(await whyNot('brief.pdf', makeWord([{ text: 'Hello' }]))).toMatch(/isn’t a PDF/);
    expect(await whyNot('photo.png', picture)).toBe(
      'photo.png isn’t a PDF, Word, Markdown or text file.',
    );
    expect(await whyNot('no ending', strToU8('Hello'))).toMatch(/isn’t a PDF, Word/);
    expect(await whyNot('data.txt', new Uint8Array([72, 0, 105]))).toMatch(/damaged/);
    expect(await whyNot('empty.md', new Uint8Array())).toBe('empty.md is empty.');
    expect(await whyNot('blank.md', strToU8('\n\n  \n'))).toBe('There is no text in blank.md.');
  });

  it('explains a password, in a PDF and in Word', async () => {
    const wanted = (name: string) =>
      `${name} needs a password. Save a copy without one, then choose that.`;
    expect(await whyNot('a.pdf', makePdf(words, { locked: true }))).toBe(wanted('a.pdf'));
    const start = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const locked = Buffer.concat([
      start,
      Buffer.alloc(500),
      Buffer.from('EncryptedPackage', 'utf16le'),
    ]);
    expect(await whyNot('a.docx', new Uint8Array(locked))).toBe(wanted('a.docx'));
    expect(await whyNot('a.doc', new Uint8Array(Buffer.concat([start, Buffer.alloc(500)])))).toBe(
      'a.doc is in Word’s old format. Open it and save it as .docx, then choose that.',
    );
  });

  it('explains a scan, and says which pages have no text', async () => {
    expect(await whyNot('scan.pdf', makePdf([[], []]))).toBe(
      'scan.pdf is a scan or a picture, so Kaj finds no text in it. Use one with text that you can select.',
    );
    // Only a page number on each, and one page of nothing.
    const numbered = [1, 2, 3].map((n) => [{ text: `Page ${n}`, x: 280, y: 30 }]);
    expect(await whyNot('scan.pdf', makePdf([...numbered, []]))).toMatch(/is a scan/);
    const mixed = await readDocument('mixed.pdf', makePdf([words[0]!, [], words[0]!]));
    expect(mixed).toMatchObject({ pages: 3, empty: [2] });
  });

  it('refuses more than 100 pages and 10 MB', async () => {
    const many = Array.from({ length: 101 }, () => words[0]!);
    expect(await whyNot('long.pdf', makePdf(many))).toBe(
      'long.pdf is too long. Kaj reads 100 pages at most.',
    );
    expect(await whyNot('long.txt', strToU8('A line of words.\n\n'.repeat(20_000)))).toMatch(
      /too long/,
    );
    expect(await whyNot('big.txt', new Uint8Array(10_000_001).fill(65))).toBe(
      'big.txt is larger than 10 MB.',
    );
  });
});

describe('files that are made to harm', () => {
  it('doesn’t unpack a Word file that becomes huge', async () => {
    const huge = zipSync({ 'word/document.xml': new Uint8Array(80_000_000).fill(32) });
    expect(huge.length).toBeLessThan(200_000);
    expect(await whyNot('bomb.docx', huge)).toBe(
      'bomb.docx holds too much. Leave out pictures and attachments, then save it again.',
    );
    // The same, but it says that it is small. No more than it says is ever unpacked.
    const lying = huge.slice();
    const view = new DataView(lying.buffer, lying.byteOffset, lying.length);
    for (let at = 0; at + 28 < lying.length; at += 1) {
      const sign = view.getUint32(at, true);
      if (sign === 0x02014b50) view.setUint32(at + 24, 100, true);
      if (sign === 0x04034b50) view.setUint32(at + 22, 100, true);
    }
    expect(await whyNot('bomb.docx', lying)).toMatch(/damaged/);
  });

  it('doesn’t fill in what a Word file declares itself', async () => {
    const laughs = Array.from(
      { length: 12 },
      (_, n) => `<!ENTITY l${n + 1} "${`&l${n};`.repeat(10)}">`,
    );
    const xml = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY l0 "lol"><!ENTITY f SYSTEM "file:///etc/passwd">${laughs.join('')}]><w:document><w:body><w:p><w:r><w:t>&l12;&f;</w:t></w:r></w:p></w:body></w:document>`;
    const bytes = zipSync({ 'word/document.xml': strToU8(xml) });
    expect(await whyNot('laughs.docx', bytes)).toMatch(/damaged/);
  });

  it('ends a process that takes too much memory', async () => {
    const stream = deflateSync(Buffer.alloc(400_000_000, ' '));
    const bytes = makePdf([[]], { stream });
    expect(bytes.length).toBeLessThan(1_000_000);
    const read = await readApart('pdf', bytes, { seconds: 15, memory: 220_000_000 });
    expect(read).toEqual({ problem: 'heavy' });
  });

  it('ends a process that takes too long', async () => {
    const started = performance.now();
    const read = await readApart('text', strToU8('Hello'), { seconds: 0.01, memory: 1e9 });
    expect(read).toEqual({ problem: 'heavy' });
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('reads two at a time and still answers everyone', async () => {
    const all = Array.from({ length: 6 }, (_, n) => readDocument(`${n}.txt`, strToU8(`File ${n}`)));
    const texts = (await Promise.all(all)).flatMap((read) => shown(read.blocks));
    expect(texts).toEqual(Array.from({ length: 6 }, (_, n) => `heading7: File ${n}`));
  });

  it('reads apart from everything else: no files, no settings, no other programs', () => {
    const tries = `
      const { readFileSync, writeFileSync } = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const { Worker } = require('node:worker_threads');
      const said = [
        () => readFileSync('${process.cwd()}/.env.example'),
        () => readFileSync('/etc/hosts'),
        () => writeFileSync('${tmpdir()}/kaj-written', 'x'),
        () => spawnSync('ls'),
        () => new Worker('1', { eval: true }),
      ].map((act) => { try { act(); return 'allowed'; } catch (error) { return error.code; } });
      process.stdout.write(JSON.stringify([...said, process.env.KAJ_SECRET ?? 'no secret']));`;
    process.env.KAJ_SECRET ??= 'something';
    const { stdout } = spawnSync(process.execPath, [...apart.args, '-e', tries], {
      ...apart.options,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const denied = 'ERR_ACCESS_DENIED';
    expect(JSON.parse(stdout.toString())).toEqual([...Array(5).fill(denied), 'no secret']);
  });
});

describe('what is held in memory', () => {
  const ctx = (userId: string, workspaceId = 'w1') => ({ userId, workspaceId }) as Ctx;
  const document = {
    name: 'a.md',
    kind: 'markdown' as const,
    bytes: 5,
    pages: 1,
    paged: false,
    empty: [],
    blocks: [{ kind: 'text' as const, text: 'Hello', page: null }],
  };
  afterEach(() => vi.useRealTimers());

  it('is only for whoever chose the file, and gone after an hour', () => {
    vi.useFakeTimers();
    const before = countHeld();
    const id = hold(ctx('ana'), document);
    expect(heldBy(ctx('ana'), id)).toBe(document);
    expect(heldBy(ctx('ben'), id)).toBeNull();
    expect(heldBy(ctx('ana', 'w2'), id)).toBeNull();
    vi.advanceTimersByTime(59 * 60 * 1000);
    expect(heldBy(ctx('ana'), id)).toBe(document);
    vi.advanceTimersByTime(61 * 1000);
    expect(heldBy(ctx('ana'), id)).toBeNull();
    expect(countHeld()).toBe(before);
  });

  it('forgets a person’s oldest files first', () => {
    const ids = Array.from({ length: 31 }, () => hold(ctx('ana'), document));
    expect(heldBy(ctx('ana'), ids[0]!)).toBeNull();
    expect(heldBy(ctx('ana'), ids[1]!)).toBe(document);
    ids.forEach(forget);
    expect(heldBy(ctx('ana'), ids[30]!)).toBeNull();
  });
});
