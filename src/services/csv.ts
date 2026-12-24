type Cell = string | number;

/**
 * Spreadsheets run text that starts with one of these as a formula, and anyone can write a title or
 * a note. An apostrophe in front makes it plain text. Numbers are ours, so they stay numbers.
 */
const risky = /^[\s\p{Cf}]*[=+\-@|%\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/u;

const show = (cell: Cell) => {
  if (typeof cell === 'number') return String(cell);
  const safe = risky.test(cell) ? `'${cell}` : cell;
  return /[",;\r\n\t]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The mark at the start tells Excel that the text is UTF-8. Without it Bangla is unreadable. */
export const toCsv = (rows: Cell[][]) =>
  `\uFEFF${rows.map((row) => row.map(show).join(',')).join('\r\n')}\r\n`;
