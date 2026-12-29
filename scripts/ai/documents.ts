import { readdir, readFile } from 'node:fs/promises';
import { readDocument } from '../../src/services/documents/reading.js';
import { findAsked, type Asked } from '../../src/services/documents/sentences.js';

/*
 * The invented documents in tests/fixtures/documents, and the keys that say what is asked for in them.
 * Both were written by someone who didn't know how Kaj looks for it.
 */

type Key = {
  requirements: { text: string; summary: string }[];
  contradictions: { between: [string, string]; about: string }[];
};
const folder = new URL('../../tests/fixtures/documents/', import.meta.url);

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’']/g, '')
    .match(/[\p{L}\p{N}]+/gu) ?? [];
/** Whether a sentence of a document is the one in the key. */
export function says(sentence: string, wanted: string) {
  const mine = new Set(words(sentence));
  const theirs = words(wanted);
  return theirs.filter((word) => mine.has(word)).length >= theirs.length * 0.85;
}

export async function readSets(): Promise<{ name: string; asked: Asked[]; key: Key }[]> {
  return Promise.all(
    (await readdir(folder)).map(async (name) => {
      const files = (await readdir(new URL(`${name}/`, folder))).filter(
        (one) => one !== 'key.json',
      );
      const read = (file: string) => readFile(new URL(encodeURI(`${name}/${file}`), folder));
      const documents = await Promise.all(
        files.map(async (file) => readDocument(file, new Uint8Array(await read(file)))),
      );
      return {
        name,
        asked: documents.flatMap((one, index) => findAsked(one, index).asked),
        key: JSON.parse((await read('key.json')).toString()) as Key,
      };
    }),
  );
}
