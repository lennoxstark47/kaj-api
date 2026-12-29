/*
 * Finding titles that say much the same, without a model. It compares letters, three at a time, as
 * PostgreSQL's pg_trgm does, and words, where a word that few titles have counts for more. pg_trgm
 * itself isn't used, because in a database with the "C" locale, as ours are, it sees no letters in
 * Bangla at all.
 */

/** From here on, two titles are alike. A working answer, to look at after a month of use. */
export const alikeFrom = 0.45;

/** Each word once. Marks belong to it: without them Bangla falls apart at every vowel sign. */
const wordsOf = (title: string) => [
  ...new Set(
    title
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [],
  ),
];

/**
 * As if there were this many more titles. Without it, a project whose first tickets all start with
 * "Send a reminder when" would take those words for common ones, and find none of them alike.
 */
const imagined = 20;

/**
 * Every title of a project, read once, so that many can be compared with them. Titles share most of
 * their words, so letters are worked out once for each word. Three letters become a number, because
 * thousands of short texts would cost more than all the comparing.
 */
export function readTitles<T extends { title: string }>(items: T[]) {
  const all = items.map((item) => ({ item, words: wordsOf(item.title) }));
  const having = new Map<string, number[]>();
  all.forEach(({ words }, index) => {
    for (const word of words) {
      const known = having.get(word);
      if (known) known.push(index);
      else having.set(word, [index]);
    }
  });

  const numbers = new Map<string, number>();
  const letters = new Map<string, number[]>();
  const lettersOf = (word: string) => {
    const known = letters.get(word);
    if (known) return known;
    const padded = `  ${word} `;
    const found: number[] = [];
    for (let i = 0; i + 3 <= padded.length; i += 1) {
      const three = padded.slice(i, i + 3);
      let number = numbers.get(three);
      if (number === undefined) numbers.set(three, (number = numbers.size));
      found.push(number);
    }
    letters.set(word, found);
    return found;
  };

  /** How alike each one is to this title, from 0 to 1. Those with no word in common are left out. */
  return function compare(text: string): { item: T; alike: number }[] {
    const wanted = wordsOf(text);
    const weight = (word: string) =>
      Math.log((all.length + imagined) / ((having.get(word)?.length ?? 0) + 1));
    const sum = (words: string[]) => words.reduce((total, word) => total + weight(word), 0);
    const shared = new Map<number, number>();
    for (const word of wanted) {
      for (const index of having.get(word) ?? []) {
        shared.set(index, (shared.get(index) ?? 0) + weight(word));
      }
    }
    const ownWeight = sum(wanted);
    const ownLetters = new Set(wanted.flatMap(lettersOf));
    /** By the number of three letters: the last title that had them, so each counts once in it. */
    const lastIn: number[] = [];
    const result: { item: T; alike: number }[] = [];
    for (const [index, common] of shared) {
      const { item, words } = all[index]!;
      const said = (2 * common) / (ownWeight + sum(words));
      // They share only common words. The spelling would have to be nearly the same to make up for
      // it, and then they would share other words too.
      if (said < 0.1) continue;
      let [size, same] = [0, 0];
      for (const word of words) {
        for (const three of lettersOf(word)) {
          if (lastIn[three] === index) continue;
          lastIn[three] = index;
          size += 1;
          if (ownLetters.has(three)) same += 1;
        }
      }
      const spelled = same / (ownLetters.size + size - same);
      result.push({ item, alike: (said + spelled) / 2 });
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
