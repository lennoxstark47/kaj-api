/*
 * Finding titles that say much the same, without a model. It compares letters, three at a time, as
 * PostgreSQL's pg_trgm does, and words, where a word that few titles have counts for more. pg_trgm
 * itself isn't used, because in a database with the "C" locale, as ours are, it sees no letters in
 * Bangla at all.
 */

/** From here on, two titles are alike. A working answer, to look at after a month of use. */
export const alikeFrom = 0.45;

type Title = { words: string[]; letters: () => Set<string> };

export function readTitle(title: string): Title {
  // Marks belong to the word: without them Bangla falls apart at every vowel sign.
  const found =
    title
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const words = [...new Set(found)];
  let letters: Set<string> | undefined;
  return {
    words,
    letters: () => {
      if (letters) return letters;
      letters = new Set();
      for (const word of words) {
        const padded = `  ${word} `;
        for (let i = 0; i + 3 <= padded.length; i += 1) letters.add(padded.slice(i, i + 3));
      }
      return letters;
    },
  };
}

/**
 * As if there were this many more titles. Without it, a project whose first tickets all start with
 * "Send a reminder when" would take those words for common ones, and find none of them alike.
 */
const imagined = 20;

/** Every title of a project, read once, so that many can be compared with them. */
export function readTitles<T extends { title: string }>(items: T[]) {
  const all = items.map((item) => ({ item, title: readTitle(item.title) }));
  const having = new Map<string, number[]>();
  all.forEach(({ title }, index) => {
    for (const word of title.words) {
      const known = having.get(word);
      if (known) known.push(index);
      else having.set(word, [index]);
    }
  });

  /** How alike each one is to this title, from 0 to 1. Those with no word in common are left out. */
  return function compare(text: string): { item: T; alike: number }[] {
    const wanted = readTitle(text);
    const weight = (word: string) =>
      Math.log((all.length + imagined) / ((having.get(word)?.length ?? 0) + 1));
    const sum = (words: string[]) => words.reduce((total, word) => total + weight(word), 0);
    const shared = new Map<number, number>();
    for (const word of wanted.words) {
      for (const index of having.get(word) ?? []) {
        shared.set(index, (shared.get(index) ?? 0) + weight(word));
      }
    }
    const ownWeight = sum(wanted.words);
    const letters = wanted.letters();
    const result: { item: T; alike: number }[] = [];
    for (const [index, common] of shared) {
      const { item, title } = all[index]!;
      const words = (2 * common) / (ownWeight + sum(title.words));
      // They share only common words. The spelling would have to be nearly the same to make up for
      // it, and then they would share other words too.
      if (words < 0.1) continue;
      const theirs = title.letters();
      let same = 0;
      for (const three of letters) if (theirs.has(three)) same += 1;
      const spelled = same / (letters.size + theirs.size - same);
      result.push({ item, alike: (words + spelled) / 2 });
    }
    return result;
  };
}

export type Traits = { type: string; parentId: string | null; labels: string[] };

/**
 * Whether they are of one type, in one epic, and share a label. It only puts titles that are alike in
 * order, and never makes two tickets alike whose titles are not.
 */
export function kinship(a: Traits, b: Traits) {
  return (
    Number(a.type === b.type) +
    Number(a.parentId !== null && a.parentId === b.parentId) +
    Number(a.labels.some((label) => b.labels.includes(label)))
  );
}
