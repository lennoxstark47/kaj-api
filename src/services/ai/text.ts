/*
 * What is taken out of a text before it is sent. The settings page promises that code and email
 * addresses never are, so this happens in one place, for every job.
 */

// It only begins where a word begins, or a very long word would be read again from each letter.
const email = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const inlineCode = /`[^`\n]+`/g;

export type Sendable = {
  text: string;
  /** Puts back what was taken out, in what a model wrote about it. */
  restore: (written: string) => string;
};

/**
 * Blocks of code, quotes and repeated lines go. Names in code, and addresses, get a number instead.
 * Several texts that are sent together share "taken", so that a number means one thing in all of them.
 */
export function forModel(text: string, taken: string[] = []): Sendable {
  const hide = (what: string) => (found: string) => {
    const known = taken.indexOf(found);
    if (known >= 0) return `[${what} ${known + 1}]`;
    taken.push(found);
    return `[${what} ${taken.length}]`;
  };
  const seen = new Set<string>();
  let code = false;
  const kept: string[] = [];
  for (const line of withoutFiles(text).normalize('NFC').split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      code = !code;
      continue;
    }
    if (code || /^\s*>/.test(line)) continue;
    const plain = line.trim();
    if (plain !== '' && seen.has(plain)) continue;
    seen.add(plain);
    kept.push(line.replace(inlineCode, hide('code')).replace(email, hide('email')));
  }
  return {
    text: kept.join('\n'),
    restore: (written) =>
      written.replace(/\[(?:code|email) (\d+)\]/g, (all, n: string) => taken[Number(n) - 1] ?? all),
  };
}

/**
 * A text without its references to attached files. A picture goes, because nothing here can see it, and
 * a file keeps its name. The ids in them are only numbers to whoever reads the text.
 */
export const withoutFiles = (text: string) =>
  text.replace(
    /(!?)\[((?:\\.|[^\]\\\n])*)\]\(<?kajfile:[^)\n]*\)/g,
    (_all, picture: string, name: string) => (picture ? '' : name),
  );

/** Ends of sentences in Latin scripts need a space after them, or "3.5" would be two. */
const sentenceEnd = /(?<=[.!?])\s+|(?<=[।॥。！？؟])\s*/u;
export const sentencesOf = (text: string) =>
  text
    .split(sentenceEnd)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '');

export const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The digits of any script, as the ones everybody's keyboard has. "১২" and "12" are the same. */
const plainDigits = (text: string) =>
  text.replace(/\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0)!;
    let zero = code;
    while (code - zero < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero -= 1;
    return String(code - zero);
  });

const inWords: Record<string, string> = {
  ...Object.fromEntries(
    'one two three four five six seven eight nine ten eleven twelve'
      .split(' ')
      .map((word, index) => [word, String(index + 1)]),
  ),
  fifteen: '15',
  twenty: '20',
  thirty: '30',
  forty: '40',
  fifty: '50',
  sixty: '60',
};
/** The numbers in a text. "two hours" and "2 hours" say the same. */
export const numbersIn = (text: string) =>
  new Set(
    (
      plainDigits(text)
        .toLowerCase()
        .match(/\d+(?:[.,:]\d+)*|\p{L}+/gu) ?? []
    ).flatMap((word) => (/^\d/.test(word) ? [word] : (inWords[word] ?? []))),
  );

/** Numbers and quoted names in a draft that the text it is about doesn't have. */
export function madeUp(draft: string, about: string) {
  const [said, known] = [draft, about].map((text) => plainDigits(text).toLowerCase()) as [
    string,
    string,
  ];
  const numbers = numbersIn(known);
  const quoted = [...said.matchAll(/[“"«]([^”"»]+)[”"»]/g)].map((match) => match[1]!.trim());
  return [
    ...(said.match(/\d+(?:[.,:]\d+)*/g) ?? []).filter((number) => !numbers.has(number)),
    ...quoted.filter((name) => !known.includes(name)),
  ];
}
