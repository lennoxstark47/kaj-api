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

/** Blocks of code, quotes and repeated lines go. Names in code, and addresses, get a number instead. */
export function forModel(text: string): Sendable {
  const taken: string[] = [];
  const hide = (what: string) => (found: string) => {
    const known = taken.indexOf(found);
    if (known >= 0) return `[${what} ${known + 1}]`;
    taken.push(found);
    return `[${what} ${taken.length}]`;
  };
  const seen = new Set<string>();
  let code = false;
  const kept: string[] = [];
  for (const line of text.normalize('NFC').split(/\r?\n/)) {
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

/** Ends of sentences in Latin scripts need a space after them, or "3.5" would be two. */
const sentenceEnd = /(?<=[.!?])\s+|(?<=[।॥。！？؟])\s*/u;
export const sentencesOf = (text: string) =>
  text
    .split(sentenceEnd)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '');
