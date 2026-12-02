// What a document is, before its text is read: which of the kinds Offlane
// reads it is, how its bytes are written, and where a long one is cut.
//
// A text file says nothing of how it is written, so it is found out: a byte
// order mark says UTF-8 or UTF-16; bytes that are all good UTF-8 are taken
// as UTF-8, since other text almost never is; anything else is read as the
// Western encoding older Macs and Windows wrote. Bytes holding a NUL with no
// byte order mark aren't taken as text at all, as no text file has one.
//
// No Electron, Node or React imports, so every side loads it.
import { decodeWindows1252 } from './windows1252';

/** The most characters read from one document. Past it, the rest is left
 *  out and the person is told. */
export const MAX_DOCUMENT_CHARS = 2_000_000;

/** The most bytes read of a file that is read directly: enough for
 *  `MAX_DOCUMENT_CHARS` in any encoding read, as no character takes more
 *  than four bytes in UTF-8 or UTF-16, and a byte order mark. */
export const MAX_DOCUMENT_BYTES = MAX_DOCUMENT_CHARS * 4 + 4;

/** How a document's text is reached: read as it is, turned into text by
 *  macOS's converter, or read page by page from a PDF. */
export type DocumentKind =
  | 'plain'
  | 'markdown'
  | 'srt'
  | 'vtt'
  | 'rich'
  | 'pdf';

const kinds: Record<string, DocumentKind> = {
  txt: 'plain',
  text: 'plain',
  md: 'markdown',
  markdown: 'markdown',
  srt: 'srt',
  vtt: 'vtt',
  rtf: 'rich',
  doc: 'rich',
  docx: 'rich',
  html: 'rich',
  htm: 'rich',
  odt: 'rich',
  pdf: 'pdf',
};

/** The kind of document a file name says it is; null for one Offlane
 *  doesn't read as text. */
export function documentKindOf(name: string): DocumentKind | null {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return (
    (extension && Object.hasOwn(kinds, extension) && kinds[extension]) || null
  );
}

/** Every extension read as text, without its dot, for a file picker. */
export const DOCUMENT_EXTENSIONS: readonly string[] = Object.keys(kinds);

/** The encodings a text file is read in. "windows-1252" is Latin-1 with
 *  the quotes and dashes Windows put in its unused places; it is what
 *  browsers read for "latin1" too. */
export type Encoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252';

/** How a file's bytes are written, and how many bytes of byte order mark
 *  start it. */
export interface Detected {
  encoding: Encoding;
  mark: number;
}

const startsWith = (bytes: Uint8Array, mark: readonly number[]) =>
  mark.every((byte, i) => bytes[i] === byte);

/** Whether `bytes` are all good UTF-8. */
function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * How `bytes` are written: by their byte order mark, else UTF-8 if they all
 * are, else Windows' Western encoding. `cut` says the bytes are only the
 * start of a file, so a UTF-8 character cut short at their end doesn't
 * count against UTF-8. Null for bytes that aren't text: a NUL with no byte
 * order mark, as a picture or a program has.
 */
export function detectEncoding(
  bytes: Uint8Array,
  cut = false,
): Detected | null {
  if (startsWith(bytes, [0xef, 0xbb, 0xbf]))
    return { encoding: 'utf-8', mark: 3 };
  if (startsWith(bytes, [0xff, 0xfe])) return { encoding: 'utf-16le', mark: 2 };
  if (startsWith(bytes, [0xfe, 0xff])) return { encoding: 'utf-16be', mark: 2 };
  if (bytes.includes(0)) return null;
  const whole = cut ? wholeCharacters(bytes, 'utf-8') : bytes;
  return { encoding: isUtf8(whole) ? 'utf-8' : 'windows-1252', mark: 0 };
}

/**
 * `bytes` without a character cut short at their end, as reading only the
 * start of a long file leaves one: for UTF-8, the bytes of an unfinished
 * character; for UTF-16, an odd byte and a lone first half of a pair. The
 * Western encoding has one byte for each character, so nothing is cut.
 */
export function wholeCharacters(
  bytes: Uint8Array,
  encoding: Encoding,
): Uint8Array {
  if (encoding === 'windows-1252') return bytes;
  if (encoding === 'utf-8') {
    // Back to the first byte of the last character, then keep it only if
    // all its bytes are there.
    let start = bytes.length - 1;
    while (start >= 0 && (bytes[start] & 0xc0) === 0x80) start -= 1;
    if (start < 0) return bytes.subarray(0, 0);
    const lead = bytes[start];
    const length =
      lead < 0x80
        ? 1
        : lead >= 0xf0
          ? 4
          : lead >= 0xe0
            ? 3
            : lead >= 0xc0
              ? 2
              : 1;
    return start + length <= bytes.length ? bytes : bytes.subarray(0, start);
  }
  let end = bytes.length - (bytes.length % 2);
  if (end >= 2) {
    const unit =
      encoding === 'utf-16le'
        ? bytes[end - 2] | (bytes[end - 1] << 8)
        : (bytes[end - 2] << 8) | bytes[end - 1];
    if (unit >= 0xd800 && unit <= 0xdbff) end -= 2;
  }
  return bytes.subarray(0, end);
}

/** A file's text, and how it was written. */
export interface Decoded {
  text: string;
  encoding: Encoding;
}

/**
 * A text file's bytes as text, with Mac and Windows line endings made
 * plain ones. `cut` says the bytes are only the start of the file, so a
 * character they end part way through is left out. Null for bytes that
 * aren't text (see `detectEncoding`), or that say they are UTF-16 and
 * aren't.
 */
export function decodeDocument(bytes: Uint8Array, cut = false): Decoded | null {
  const detected = detectEncoding(bytes, cut);
  if (!detected) return null;
  const { encoding, mark } = detected;
  let body = bytes.subarray(mark);
  if (cut) body = wholeCharacters(body, encoding);
  let text: string;
  try {
    // Strictly, so bytes that say they are UTF-8 or UTF-16 and aren't
    // never quietly become the replacement character.
    text =
      encoding === 'windows-1252'
        ? decodeWindows1252(body)
        : new TextDecoder(encoding, { fatal: true }).decode(body);
  } catch {
    return null;
  }
  // A NUL is no more text in UTF-16 than in any other encoding.
  if (text.includes('\0')) return null;
  return { text: plainLines(text), encoding };
}

/** `text` with Windows (CR LF) and old Mac (CR) line endings made LF. */
export const plainLines = (text: string) => text.replace(/\r\n?/g, '\n');

/** Text kept to a length, and whether any was left out. */
export interface Capped {
  text: string;
  cut: boolean;
}

/**
 * `text` kept to `most` characters (UTF-16 units, as a string counts
 * them), never splitting an emoji or other character written as a pair.
 * It is cut at the last line break before the limit when there is one in
 * its last tenth, so the text never ends half way through a word.
 */
export function capText(
  text: string,
  most: number = MAX_DOCUMENT_CHARS,
): Capped {
  if (text.length <= most) return { text, cut: false };
  let end = most;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  const breakAt = text.lastIndexOf('\n', end - 1);
  if (breakAt >= end - Math.floor(most / 10) && breakAt > 0) end = breakAt + 1;
  return { text: text.slice(0, end), cut: true };
}

/** Said under a result when a document was longer than Offlane reads. */
export function cutNote(most: number = MAX_DOCUMENT_CHARS): string {
  return `Only the first ${most.toLocaleString('en-GB')} characters were read; the rest was left out.`;
}
