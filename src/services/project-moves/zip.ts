import { crc32 } from 'node:zlib';

/*
 * The least of ZIP that a project file needs, written and read strictly. Every size is in front of its
 * file, so reading never has to guess where one ends, even when an attachment is itself a ZIP. People
 * can open the file with any program.
 */

export class DamagedFile extends Error {
  constructor(why: string) {
    super(`The file is damaged: ${why}`);
  }
}

export type Entry = {
  name: string;
  bytes: Uint8Array;
  /** Already deflated, from this size. */ expanded?: number;
  crc?: number;
};

const localMark = 0x04034b50;
const centralMark = 0x02014b50;
const endMark = 0x06054b50;
const localBytes = 30;
const centralBytes = 46;
const endBytes = 22;
const utf8Names = 0x0800;
const longestName = 200;

/** How large the ZIP will be, to say so before it is sent. */
export const zipBytes = (entries: { name: string; bytes: number }[]) =>
  entries.reduce(
    (sum, { name, bytes }) => sum + localBytes + centralBytes + 2 * Buffer.byteLength(name) + bytes,
    endBytes,
  );

export async function* writeZip(entries: AsyncIterable<Entry>): AsyncGenerator<Uint8Array> {
  const central: Buffer[] = [];
  let offset = 0;
  for await (const { name, bytes, expanded, crc } of entries) {
    const title = Buffer.from(name);
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(utf8Names, 2);
    shared.writeUInt16LE(expanded === undefined ? 0 : 8, 4);
    // 1 January 1980. When it was exported is inside.
    shared.writeUInt16LE(0, 6);
    shared.writeUInt16LE(0x21, 8);
    shared.writeUInt32LE(crc ?? crc32(bytes), 10);
    shared.writeUInt32LE(bytes.length, 14);
    shared.writeUInt32LE(expanded ?? bytes.length, 18);
    shared.writeUInt16LE(title.length, 22);
    const local = Buffer.alloc(4);
    local.writeUInt32LE(localMark);
    yield Buffer.concat([local, shared, title]);
    yield bytes;
    const front = Buffer.alloc(6);
    front.writeUInt32LE(centralMark);
    front.writeUInt16LE(20, 4);
    const back = Buffer.alloc(centralBytes - 6 - 26);
    back.writeUInt32LE(offset, 10);
    central.push(front, shared, back, title);
    offset += localBytes + title.length + bytes.length;
  }
  const list = Buffer.concat(central);
  const end = Buffer.alloc(endBytes);
  end.writeUInt32LE(endMark);
  const count = central.length / 4;
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  yield list;
  yield end;
}

/**
 * The files of a ZIP that writeZip wrote, one at a time, as its bytes come in. mostBytes says how large
 * each may be, before any of it is kept.
 */
export async function* readZip(
  chunks: AsyncIterable<Uint8Array>,
  mostBytes: (name: string) => number,
): AsyncGenerator<{
  name: string;
  bytes: Buffer;
  deflated: boolean;
  expanded: number;
  crc: number;
}> {
  const source = chunks[Symbol.asyncIterator]();
  let waiting: Uint8Array[] = [];
  let have = 0;
  async function take(count: number): Promise<Buffer> {
    while (have < count) {
      const next = await source.next();
      if (next.done) throw new DamagedFile('it ends too early');
      waiting.push(next.value);
      have += next.value.length;
    }
    const all =
      waiting.length === 1
        ? Buffer.from(waiting[0]!.buffer, waiting[0]!.byteOffset, waiting[0]!.length)
        : Buffer.concat(waiting);
    waiting = [all.subarray(count)];
    have -= count;
    return all.subarray(0, count);
  }
  try {
    for (;;) {
      const mark = (await take(4)).readUInt32LE();
      if (mark === centralMark || mark === endMark) return;
      if (mark !== localMark) throw new DamagedFile('this is not a project file');
      const head = await take(26);
      const method = head.readUInt16LE(4);
      const size = head.readUInt32LE(14);
      const nameBytes = head.readUInt16LE(22);
      if (
        head.readUInt16LE(2) !== utf8Names ||
        (method !== 0 && method !== 8) ||
        head.readUInt16LE(24) !== 0 ||
        nameBytes > longestName
      ) {
        throw new DamagedFile('Kaj did not write it');
      }
      const name = (await take(nameBytes)).toString();
      if (size > mostBytes(name)) throw new DamagedFile('a part of it is too large');
      const bytes = await take(size);
      const deflated = method === 8;
      const crc = head.readUInt32LE(10);
      if (!deflated && crc32(bytes) !== crc) throw new DamagedFile('its contents changed');
      yield { name, bytes, deflated, expanded: head.readUInt32LE(18), crc };
    }
  } finally {
    await source.return?.();
  }
}
