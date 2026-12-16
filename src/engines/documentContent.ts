// SPDX-License-Identifier: GPL-3.0-or-later
//
// What a document the Office document converter made holds: its text, as
// far as it is read, and whether any pictures are in it. A conversion that
// ends well can still give back a document without the PDF's text, as when
// the converter leaves out text drawn unseen over a picture of the page (a
// searchable scan), so Convert PDF looks before it calls a result done.
//
// The Office and OpenDocument formats are zips: their parts are found by
// their list at the end, and the few that hold text are read here, through
// the file's own handle. A part is inflated as a stream, off the main
// thread, and only its first few megabytes: enough to find text, and to
// tell whether the words looked for are there in a document of any usual
// length. What isn't read is said, so a long document is never judged by
// its start alone. RTF is read as it is, as far. Nothing in the file is run
// or followed.
//
// No Electron import.
import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createInflateRaw } from 'node:zlib';

import yauzl from 'yauzl';

import type { PdfToOfficeFormat } from '../../shared/documentFormats';

/** What a document holds. */
export type DocumentContent = {
  /** Its text, as far as it was read, with a space where a paragraph, a
   *  cell or a line ends. */
  text: string;
  /** Whether all of it was read: false when a part was too long, damaged
   *  or stored in a way not read here. */
  whole: boolean;
  /** Any picture. */
  pictures: boolean;
};

/** The most of one part, or of an RTF file, that is read to look in it. */
export const MAX_PART_BYTES = 8 * 1024 * 1024;

/** The most of all the parts that is read. */
const MAX_READ_BYTES = 32 * 1024 * 1024;

/** The most entries a document's zip is listed to: far more than any has. */
const MAX_ENTRIES = 100_000;

/** How much of a part's packed bytes is read from the file at a time. */
const CHUNK = 256 * 1024;

/** How a part's text is found: what matches `words` is its text, its first
 *  group the words themselves, any other match a break between words; for
 *  `body`, all of an OpenDocument body that isn't markup. Runs of text in
 *  one paragraph are joined as they are, so a word split over two runs is
 *  whole again. */
type Words = RegExp | 'body';

/** Where each zip format keeps its text, and its pictures. */
const ZIP_PARTS: Record<
  Exclude<PdfToOfficeFormat, 'rtf'>,
  { text: RegExp; pictures: RegExp; words: Words }
> = {
  docx: {
    text: /^word\/(?:document|header\d*|footer\d*|footnotes|endnotes)\.xml$/,
    pictures: /^word\/media\/./,
    words:
      /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<\/w:p>|<w:(?:tab|br|cr)\b[^>]*\/>/g,
  },
  pptx: {
    text: /^ppt\/slides\/slide\d+\.xml$/,
    pictures: /^ppt\/media\/./,
    words: /<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>|<\/a:p>|<a:br\b[^>]*>/g,
  },
  xlsx: {
    text: /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/,
    pictures: /^xl\/media\/./,
    // A shared or inline string, or a cell's value, each a word apart.
    words: /<(?:t|v)(?:\s[^>]*)?>([^<]*)<\/(?:t|v)>|<\/(?:si|c|is)>/g,
  },
  odt: { text: /^content\.xml$/, pictures: /^Pictures\/./, words: 'body' },
  odp: { text: /^content\.xml$/, pictures: /^Pictures\/./, words: 'body' },
  ods: { text: /^content\.xml$/, pictures: /^Pictures\/./, words: 'body' },
};

/** The characters XML names, by name. */
const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** `text` as XML writes it, read back: references made characters again. */
export function xmlText(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi,
    (all, hex: string | undefined, dec: string | undefined, name?: string) => {
      if (name) return NAMED[name.toLowerCase()] ?? all;
      const code = hex ? parseInt(hex, 16) : Number(dec);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    },
  );
}

/**
 * What of `xml` is outside its tags, in one pass: a tag (a "<" with a name,
 * a closing slash, or "!" or "?" after it, up to its ">") is dropped, so a
 * word split by a span stays whole; any other "<" becomes a space; and a
 * tag the read stopped inside is dropped with the rest.
 */
export function outsideTags(xml: string): string {
  const kept: string[] = [];
  let from = 0;
  let at = xml.indexOf('<');
  while (at !== -1) {
    kept.push(xml.slice(from, at));
    if (/[A-Za-z_/!?]/.test(xml[at + 1] ?? '')) {
      const end = xml.indexOf('>', at + 1);
      if (end === -1) return kept.join('');
      from = end + 1;
    } else {
      kept.push(' ');
      from = at + 1;
    }
    at = xml.indexOf('<', from);
  }
  kept.push(xml.slice(from));
  return kept.join('');
}

/** The text of a part's XML, found by `words`. */
export function partText(xml: string, words: Words): string {
  if (words === 'body') {
    // OpenDocument: everything in the body that isn't markup is the
    // document's own text; spaces, tabs, breaks and paragraphs' ends part
    // words.
    const at = xml.search(/<office:body[\s>]/);
    if (at === -1) return '';
    return xmlText(
      outsideTags(
        xml
          .slice(at)
          .replace(
            /<text:(?:s|tab|line-break)\b[^>]*\/>|<\/(?:text:p|text:h|table:table-cell)>/g,
            ' ',
          ),
      ),
    );
  }
  const pieces: string[] = [];
  for (const match of xml.matchAll(words)) {
    pieces.push(match[1] === undefined ? ' ' : xmlText(match[1]));
  }
  return pieces.join('');
}

/** The groups of RTF that hold no text of the document's: its tables of
 *  fonts, colours and styles, pictures, and every group marked as one a
 *  reader may skip. */
const RTF_SKIPPED =
  /^(?:\*|pict|fonttbl|colortbl|stylesheet|info|listtable|listoverridetable|rsidtbl|generator|xmlnstbl|themedata|colorschememapping|latentstyles|datastore|filetbl|revtbl|header\w*|footer\w*|object|shppict|nonshppict)$/;

/** The RTF control words that end a line of text, a cell or a paragraph. */
const RTF_BREAKS = /^(?:par|line|tab|cell|row|sect|page|emspace|enspace)$/;

/**
 * The text RTF `source` shows, roughly: the groups that hold none left
 * out, control words dropped (those that break a line made spaces), and
 * characters written as codes made characters. Enough to tell what words
 * are there, and whether any picture is.
 */
export function rtfContent(source: string): Omit<DocumentContent, 'whole'> {
  let pictures = false;
  const text: string[] = [];
  // How deep the group being skipped started, or -1 while none is.
  let skipFrom = -1;
  let depth = 0;
  let i = 0;
  /** Skips the character a reader that doesn't know \u shows instead. */
  const skipStandIn = () => {
    if (source.startsWith("\\'", i)) i += 4;
    else if (i < source.length && !/[\\{}]/.test(source[i])) i += 1;
  };
  while (i < source.length) {
    const c = source[i];
    if (c === '{') {
      depth += 1;
      i += 1;
      if (skipFrom === -1 && source[i] === '\\') {
        const word = /^\\(\*|[a-z]+)/.exec(source.slice(i, i + 40))?.[1] ?? '';
        if (RTF_SKIPPED.test(word)) skipFrom = depth;
      }
      continue;
    }
    if (c === '}') {
      if (skipFrom === depth) skipFrom = -1;
      depth -= 1;
      i += 1;
      continue;
    }
    if (c === '\\') {
      const next = source[i + 1] ?? '';
      if (/[a-z]/i.test(next)) {
        const word = /^\\([a-z]+)(-?\d+)? ?/i.exec(source.slice(i, i + 64));
        i += word?.[0].length ?? 2;
        const name = word?.[1] ?? '';
        if (name === 'pict') pictures = true;
        if (skipFrom !== -1) continue;
        if (name === 'u' && word?.[2]) {
          // A character given by its number, as a signed 16-bit unit.
          const unit = Number(word[2]);
          text.push(String.fromCharCode(unit < 0 ? unit + 0x10000 : unit));
          skipStandIn();
        } else if (RTF_BREAKS.test(name)) {
          text.push(' ');
        }
        continue;
      }
      if (skipFrom === -1) {
        // A character given by its code, as Windows' Latin set numbers
        // them near enough; or a brace or backslash meant as one.
        if (next === "'") {
          const code = parseInt(source.slice(i + 2, i + 4), 16);
          if (Number.isFinite(code)) text.push(String.fromCharCode(code));
        } else if (/[\\{}]/.test(next)) {
          text.push(next);
        } else if (next === '~') {
          text.push(' ');
        }
      }
      i += next === "'" ? 4 : 2;
      continue;
    }
    if (skipFrom === -1 && c !== '\r' && c !== '\n') text.push(c);
    i += 1;
  }
  return { text: text.join(''), pictures };
}

/** Reads parts of a zip through a file handle for yauzl, which then only
 *  lists them: what is in a part is read here. */
class HandleReader extends yauzl.RandomAccessReader {
  constructor(private readonly handle: FileHandle) {
    super();
  }

  override _readStreamForRange(start: number, end: number): Readable {
    const { handle } = this;
    return Readable.from(
      (async function* () {
        yield await readAt(handle, start, end - start);
      })(),
    );
  }
}

/** `length` bytes of the file at `position`, or fewer at its end. */
async function readAt(
  handle: FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      length - filled,
      position + filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

type ZipPart = {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  headerOffset: number;
};

/** The parts listed in the zip open as `handle`, `size` bytes long; null
 *  if it can't be read as a zip. */
function zipParts(handle: FileHandle, size: number): Promise<ZipPart[] | null> {
  return new Promise((resolve) => {
    yauzl.fromRandomAccessReader(
      new HandleReader(handle),
      size,
      { lazyEntries: true, autoClose: false, decodeStrings: true },
      (error, zipfile) => {
        if (error || !zipfile) {
          resolve(null);
          return;
        }
        const parts: ZipPart[] = [];
        let ended = false;
        const end = (value: ZipPart[] | null) => {
          if (ended) return;
          ended = true;
          zipfile.close();
          resolve(value);
        };
        zipfile.on('error', () => end(null));
        zipfile.on('end', () => end(parts));
        zipfile.on('entry', (entry: yauzl.Entry) => {
          if (parts.length >= MAX_ENTRIES) {
            end(null);
            return;
          }
          parts.push({
            name: entry.fileName,
            method: entry.compressionMethod,
            compressedSize: entry.compressedSize,
            uncompressedSize: entry.uncompressedSize,
            headerOffset: entry.relativeOffsetOfLocalHeader,
          });
          zipfile.readEntry();
        });
        zipfile.readEntry();
      },
    );
  });
}

/** The packed bytes from `start`, `length` of them, a piece at a time. */
async function* packed(handle: FileHandle, start: number, length: number) {
  for (let done = 0; done < length; done += CHUNK) {
    const piece = await readAt(
      handle,
      start + done,
      Math.min(CHUNK, length - done),
    );
    if (piece.length === 0) return;
    yield piece;
  }
}

/**
 * Up to `most` bytes of `part`, inflated as a stream, which zlib does off
 * the main thread; whether that was all of it. Null if it can't be read:
 * damaged, or stored in a way other than the two every zip uses.
 */
async function readPart(
  handle: FileHandle,
  part: ZipPart,
  most: number,
): Promise<{ bytes: Buffer; whole: boolean } | null> {
  // The local header: 30 bytes, then the name and an extra field whose
  // lengths it gives.
  const header = await readAt(handle, part.headerOffset, 30);
  if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) return null;
  const start =
    part.headerOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (part.method === 0) {
    const length = Math.min(part.compressedSize, most);
    const bytes = await readAt(handle, start, length);
    return { bytes, whole: bytes.length === part.compressedSize };
  }
  if (part.method !== 8) return null;
  const source = Readable.from(packed(handle, start, part.compressedSize));
  const inflate = createInflateRaw();
  source.on('error', (error) => inflate.destroy(error));
  source.pipe(inflate);
  const chunks: Buffer[] = [];
  let got = 0;
  let whole = true;
  try {
    for await (const chunk of inflate as AsyncIterable<Buffer>) {
      const room = most - got;
      chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      got += Math.min(chunk.length, room);
      if (got >= most) {
        // More may follow, unread.
        whole = false;
        break;
      }
    }
  } catch {
    return null;
  } finally {
    source.destroy();
    inflate.destroy();
  }
  return { bytes: Buffer.concat(chunks), whole };
}

/**
 * What the document `file`, made in `format`, holds; null if it can't be
 * read as one, which is then not judged. Never throws for what is in the
 * file.
 */
export async function documentContent(
  file: string,
  format: PdfToOfficeFormat,
): Promise<DocumentContent | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (format === 'rtf') {
      const source = await readAt(
        handle,
        0,
        Math.min(info.size, MAX_PART_BYTES),
      );
      return {
        ...rtfContent(source.toString('latin1')),
        whole: info.size <= MAX_PART_BYTES,
      };
    }
    const where = ZIP_PARTS[format];
    const parts = await zipParts(handle, info.size);
    if (!parts) return null;
    const pictures = parts.some(
      (part) => where.pictures.test(part.name) && part.uncompressedSize > 0,
    );
    const texts: string[] = [];
    let whole = true;
    let left = MAX_READ_BYTES;
    for (const part of parts) {
      if (!where.text.test(part.name)) continue;
      if (left <= 0) {
        whole = false;
        break;
      }
      const read = await readPart(handle, part, Math.min(MAX_PART_BYTES, left));
      if (!read) {
        whole = false;
        continue;
      }
      left -= read.bytes.length;
      if (!read.whole) whole = false;
      texts.push(partText(read.bytes.toString('utf8'), where.words));
    }
    return { text: texts.join(' '), whole, pictures };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** The words of `text`, as they are compared: letters and digits, in
 *  lower case, two or more to a word. */
export function wordsOf(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).filter((word) => word.length >= 2);
}

/** Adds the words of `text` to `counts`: how many times each is there. */
export function countWords(counts: Map<string, number>, text: string): void {
  for (const word of wordsOf(text)) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
}

/** How many missing words are looked for within others: each is a search
 *  of the whole text, so only a few are. */
const LOOKED_WITHIN = 50;

/** Whether `word` is part of a longer word of `joined`, words each
 *  between nulls: not the whole of one, which stands for itself only. */
function runInto(joined: string, word: string): boolean {
  for (
    let at = joined.indexOf(word);
    at !== -1;
    at = joined.indexOf(word, at + 1)
  ) {
    const whole =
      joined[at - 1] === '\u0000' && joined[at + word.length] === '\u0000';
    if (!whole) return true;
  }
  return false;
}

/**
 * The share of `words` that are in `text`, from 0 to 1; 1 when there are
 * none. Each word in `text` stands for one of `words` only once, and not at
 * all for as many times as `besides` has it: the words the rest of the
 * document gives, which a page that shares them must not be judged by. A
 * word the text has run into others (as a line laid out without its
 * spaces) is found too, for the first few missing.
 */
export function shareFound(
  words: readonly string[],
  text: string,
  besides: ReadonlyMap<string, number> = new Map(),
): number {
  const wanted = words.flatMap(wordsOf);
  if (wanted.length === 0) return 1;
  const left = new Map<string, number>();
  countWords(left, text);
  for (const [word, count] of left) {
    const own = count - (besides.get(word) ?? 0);
    if (own > 0) left.set(word, own);
    else left.delete(word);
  }
  let joined: string | null = null;
  let looked = 0;
  let found = 0;
  for (const word of wanted) {
    const count = left.get(word) ?? 0;
    if (count > 0) {
      found += 1;
      left.set(word, count - 1);
    } else if (looked < LOOKED_WITHIN) {
      looked += 1;
      joined ??= `\u0000${[...left.keys()].join('\u0000')}\u0000`;
      if (runInto(joined, word)) found += 1;
    }
  }
  return found / wanted.length;
}
