/*
 * What may be attached. The name says what a file claims to be, and its first bytes whether that is
 * true. Only pictures are ever shown. Everything else is only ever downloaded.
 */

const text = 'text';
const zip = 'zip';
/** What Office wrote before 2007. */
const oldOffice = 'old-office';
type Inside = 'image' | 'pdf' | 'video' | 'audio' | typeof text | typeof zip | typeof oldOffice;

const endings: Record<Inside, string> = {
  image: 'png jpg jpeg gif webp',
  pdf: 'pdf',
  [zip]: 'docx xlsx pptx odt ods odp zip',
  [oldOffice]: 'doc xls ppt msg',
  video: 'mp4 m4v mov webm',
  audio: 'mp3 m4a wav ogg',
  // HTML and SVG are here too. As a download they are as harmless as any text.
  [text]:
    'txt md markdown csv tsv log json xml yaml yml html htm svg css js ts tsx jsx sql py rb go java kt swift c h cpp cs php sh toml ini conf diff patch eml ics vtt srt rtf',
};
const insideOf = new Map(
  Object.entries(endings).flatMap(([inside, all]) =>
    all.split(' ').map((ending) => [ending, inside as Inside]),
  ),
);

export const endingOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
export const isAllowed = (name: string) => insideOf.has(endingOf(name));

const signs: [string, string][] = [
  ['image/png', '\x89PNG\r\n\x1a\n'],
  ['image/jpeg', '\xff\xd8\xff'],
  ['image/gif', 'GIF87a'],
  ['image/gif', 'GIF89a'],
  ['application/pdf', '%PDF-'],
  ['application/zip', 'PK\x03\x04'],
  // An empty archive.
  ['application/zip', 'PK\x05\x06'],
  [oldOffice, '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'],
  ['video/webm', '\x1a\x45\xdf\xa3'],
  ['audio/mpeg', 'ID3'],
  ['audio/ogg', 'OggS'],
];

/** What the first bytes say, or null for text and anything unknown. */
function signOf(bytes: Uint8Array): string | null {
  const start = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 1100)).toString(
    'latin1',
  );
  for (const [type, sign] of signs) if (start.startsWith(sign)) return type;
  if (start.startsWith('RIFF') && start.slice(8, 12) === 'WEBP') return 'image/webp';
  if (start.startsWith('RIFF') && start.slice(8, 12) === 'WAVE') return 'audio/wav';
  if (start.slice(4, 8) === 'ftyp') return 'video/mp4';
  if (/^(?:moov|mdat|wide|free|skip)$/.test(start.slice(4, 8))) return 'video/mp4';
  // Sound without a title in front.
  if (bytes[0] === 0xff && (bytes[1]! & 0xe6) === 0xe2) return 'audio/mpeg';
  // Some programs write a line of their own before a PDF.
  if (start.slice(0, 1024).includes('%PDF-')) return 'application/pdf';
  return null;
}

/** Whether these bytes, the first of a file, are text in UTF-8, UTF-16 or an older single-byte way. */
function isText(bytes: Uint8Array) {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    return true;
  }
  // Text has no other control characters than these. Programs and pictures are full of them.
  return !bytes.some((byte) => byte < 0x20 && ![0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1b].includes(byte));
}

/**
 * The type to keep for a file, or null when it isn't what its name says. A picture may be another kind
 * of picture than its name says: browsers save WebP as .jpg every day, and that does no harm.
 */
export function typeOf(name: string, start: Uint8Array): string | null {
  const inside = insideOf.get(endingOf(name));
  const sign = signOf(start);
  switch (inside) {
    case 'image':
      return sign?.startsWith('image/') ? sign : null;
    case 'pdf':
      return sign === 'application/pdf' ? sign : null;
    case zip:
      // Word puts a document with a password in its older kind of file.
      return sign === 'application/zip' || sign === oldOffice ? 'application/zip' : null;
    case oldOffice:
      // Many programs save a table for Excel as .xls, and it is text or a newer file inside.
      return sign === oldOffice || sign === 'application/zip' || (!sign && isText(start))
        ? 'application/octet-stream'
        : null;
    case 'video':
    case 'audio':
      return sign?.startsWith('video/') || sign?.startsWith('audio/') ? sign : null;
    case text:
      return !sign && isText(start) ? 'text/plain' : null;
    default:
      return null;
  }
}

export const isImage = (type: string | null) => type?.startsWith('image/') ?? false;

/** Characters that aren't seen, or that turn the rest of a name around so that it shows another ending. */
// eslint-disable-next-line no-control-regex
const unseen = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const longest = 200;

/** The name as it is kept: without folders, and without what could mislead whoever reads it. */
export function cleanName(name: string) {
  const plain = name
    .normalize('NFC')
    .replace(/^.*[/\\]/s, '')
    .replace(unseen, '')
    .replace(/\s+/g, ' ')
    .trim();
  const letters = [...plain];
  if (letters.length <= longest) return plain;
  const ending = endingOf(plain);
  const kept = letters.slice(0, longest - ending.length - 2).join('');
  return `${kept.trimEnd()}…${ending && `.${ending}`}`;
}

/** Only a picture is shown. Whoever sends a file, Kaj or CloudFront, says the same about it. */
export function sentAs(name: string, type: string | null) {
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const download = `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
  return isImage(type)
    ? { type: type!, disposition: 'inline', download }
    : // A browser is never told what anything else is, so it can't run it.
      { type: 'application/octet-stream', disposition: download, download };
}
