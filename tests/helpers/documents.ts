import { deflateSync } from 'node:zlib';
import { strToU8, zipSync } from 'fflate';

/* Files made by hand, so that tests can also have broken and hostile ones. */

export const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));

type Words = { text: string; x: number; y: number; size?: number };
type PdfOptions = {
  /** Something no reader can open without a password. */
  locked?: boolean;
  /** What stands in each page's stream, in place of the words. */
  stream?: Buffer;
};

/** A PDF with these words on its pages, from the bottom left, in points. */
export function makePdf(pages: Words[][], { locked = false, stream }: PdfOptions = {}) {
  const objects: Buffer[] = [];
  const add = (body: string | Buffer) => objects.push(Buffer.from(body as string, 'latin1'));
  const kids = pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ');
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  for (const [index, words] of pages.entries()) {
    const drawn = words
      .map(({ text, x, y, size = 11 }) => {
        const safe = text.replace(/[\\()]/g, '\\$&');
        return `BT /F1 ${size} Tf ${x} ${y} Td (${safe}) Tj ET`;
      })
      .join('\n');
    const packed = stream ?? deflateSync(Buffer.from(drawn, 'latin1'));
    add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
    );
    add(
      Buffer.concat([
        Buffer.from(`<< /Length ${packed.length} /Filter /FlateDecode >>\nstream\n`),
        packed,
        Buffer.from('\nendstream'),
      ]),
    );
  }
  if (locked) {
    const key = 'ab'.repeat(32);
    add(`<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${key}> /U <${key}> >>`);
  }
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n')];
  const places: number[] = [];
  let length = parts[0]!.length;
  for (const [index, body] of objects.entries()) {
    const whole = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      body,
      Buffer.from('\nendobj\n'),
    ]);
    places.push(length);
    length += whole.length;
    parts.push(whole);
  }
  const table = places.map((place) => `${String(place).padStart(10, '0')} 00000 n \n`).join('');
  const encrypt = locked ? ` /Encrypt ${objects.length} 0 R /ID [<00> <00>]` : '';
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${encrypt} >>\nstartxref\n${length}\n%%EOF`,
    ),
  );
  return new Uint8Array(Buffer.concat(parts));
}

const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

type Part =
  | { heading: number; text: string }
  | { item: string; depth?: number }
  | { text: string; bold?: boolean }
  | { rows: string[][] }
  /** Where Word began a new page when it last showed the file. */
  | { page: true }
  /** Written as it is. */
  | { xml: string };

const run = (text: string, bold = false) =>
  `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${escape(text)}</w:t></w:r>`;

/** A Word file as Word itself writes them: styles by name, lists by number, and marks for pages. */
export function makeWord(parts: Part[], extra: Record<string, Uint8Array> = {}) {
  let mark = '';
  const paragraph = (inside: string, properties = '') => {
    const xml = `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}${mark}${inside}</w:p>`;
    mark = '';
    return xml;
  };
  const body = parts
    .map((part) => {
      if ('page' in part) {
        mark = '<w:r><w:lastRenderedPageBreak/></w:r>';
        return '';
      }
      if ('xml' in part) return part.xml;
      if ('heading' in part) {
        // The ids of styles are in the language of the program. Their names aren't.
        return paragraph(run(part.text), `<w:pStyle w:val="berschrift${part.heading}"/>`);
      }
      if ('item' in part) {
        const depth = part.depth ?? 0;
        return paragraph(
          run(part.item),
          `<w:pStyle w:val="Listenabsatz"/><w:numPr><w:ilvl w:val="${depth}"/><w:numId w:val="1"/></w:numPr>`,
        );
      }
      if ('rows' in part) {
        const cell = (text: string) => `<w:tc><w:p>${run(text)}</w:p></w:tc>`;
        return `<w:tbl>${part.rows.map((cells) => `<w:tr>${cells.map(cell).join('')}</w:tr>`).join('')}</w:tbl>`;
      }
      return paragraph(run(part.text, part.bold));
    })
    .join('');
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const names = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const styles = [1, 2, 3]
    .map(
      (level) =>
        `<w:style w:type="paragraph" w:styleId="berschrift${level}"><w:name w:val="heading ${level}"/></w:style>`,
    )
    .join('');
  return zipSync({
    '[Content_Types].xml': strToU8(`${head}<Types/>`),
    '_rels/.rels': strToU8(
      `${head}<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(
      `${head}<w:document ${names}><w:body>${body}</w:body></w:document>`,
    ),
    'word/styles.xml': strToU8(`${head}<w:styles ${names}>${styles}</w:styles>`),
    ...extra,
  });
}
