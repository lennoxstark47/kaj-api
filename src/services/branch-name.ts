const longest = 60;

/**
 * The name for an issue's branch, with its key in it: "med-42-split-one-order". Kaj links a pull
 * request to the issue by that key. A number joins the word before it, or "after MED 7" would become
 * a second key and link the pull request to MED-7 too. A title without Latin letters gives the key.
 */
export function branchName(key: string, title: string) {
  const words =
    title
      .normalize('NFKD')
      .replace(/[\u0300-\u036f'’]/g, '')
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? [];
  let name = key.toLowerCase();
  for (const [index, word] of words.entries()) {
    const joined = index > 0 && /^\d/.test(word) ? word : `-${word}`;
    if (name.length + joined.length > longest) break;
    name += joined;
  }
  return name;
}
