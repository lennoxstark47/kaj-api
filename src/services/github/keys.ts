/** A whole word such as MED-42, in capitals or not. XMED-42 and MED-421 are other keys. */
const keyShape = /(?<![\p{L}\p{N}])([a-z][a-z0-9]{1,9})-([1-9]\d{0,8})(?![\p{L}\p{N}])/giu;

/** The issue keys in some texts, each once, in the order they are found. */
export function findKeys(texts: (string | null)[], projects: string[]) {
  const wanted = new Set(projects);
  const found = new Map<string, { project: string; number: number }>();
  for (const text of texts) {
    for (const [, project, number] of (text ?? '').matchAll(keyShape)) {
      const key = project!.toUpperCase();
      if (wanted.has(key)) found.set(`${key}-${number}`, { project: key, number: Number(number) });
    }
  }
  return [...found.values()];
}
