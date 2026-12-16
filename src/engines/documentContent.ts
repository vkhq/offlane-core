// SPDX-License-Identifier: GPL-3.0-or-later
//
// What a document the Office document converter made holds: whether any
// text is in it, and whether any pictures are. A conversion that ends well
// can still give back a document with nothing in it, as when the converter
// leaves out a PDF's text that is drawn unseen over a picture of the page
// (a searchable scan), so Convert PDF asks this before it calls a result
// done.
//
// The Office and OpenDocument formats are zips: their parts are found by
// their list at the end, and the few that hold text are read here, through
// the file's own handle, each only up to a size any real document's is
// under. RTF is read as it is. Nothing in the file is run or followed; a
// part too big to read is taken to hold something, as a document that big
// isn't an empty one.
//
// No Electron import.
import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { inflateRawSync } from 'node:zlib';

import yauzl from 'yauzl';

import type { PdfToOfficeFormat } from '../../shared/documentFormats';

/** What a document holds. */
export type DocumentContent = {
  /** Any text that isn't only spaces. */
  text: boolean;
  /** Any picture. */
  pictures: boolean;
};

/** The most of one part, or of an RTF file, that is read to look in it. */
export const MAX_PART_BYTES = 128 * 1024 * 1024;

/** The most entries a document's zip is listed to: far more than any has. */
const MAX_ENTRIES = 100_000;

/** Where each zip format keeps its text, and its pictures. */
const ZIP_PARTS: Record<
  Exclude<PdfToOfficeFormat, 'rtf'>,
  { text: RegExp; pictures: RegExp; words: RegExp | 'body' }
> = {
  docx: {
    text: /^word\/(?:document|header\d*|footer\d*|footnotes|endnotes)\.xml$/,
    pictures: /^word\/media\/./,
    words: /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g,
  },
  pptx: {
    text: /^ppt\/slides\/slide\d+\.xml$/,
    pictures: /^ppt\/media\/./,
    words: /<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g,
  },
  xlsx: {
    text: /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/,
    pictures: /^xl\/media\/./,
    // A shared or inline string, or a cell's value.
    words: /<(?:t|v)(?:\s[^>]*)?>([^<]*)<\/(?:t|v)>/g,
  },
  odt: { text: /^content\.xml$/, pictures: /^Pictures\/./, words: 'body' },
  odp: { text: /^content\.xml$/, pictures: /^Pictures\/./, words: 'body' },
  ods: { text: /^content\.xml$/, pictures: /^Pictures\/./, words: 'body' },
};

/** Whether `text`, as XML writes it, is more than spaces: a reference to
 *  any character but a space is something. */
function meant(text: string): boolean {
  const plain = text.replace(/&#(?:x0*(?:20|9|a|d)|0*(?:32|9|10|13));/gi, ' ');
  return /\S/.test(plain);
}

/** Whether the XML `xml` of a part has words, by `words`. */
export function partHasText(xml: string, words: RegExp | 'body'): boolean {
  if (words === 'body') {
    // OpenDocument: everything in the body that isn't markup is the
    // document's own text.
    const at = xml.search(/<office:body[\s>]/);
    if (at === -1) return false;
    return meant(xml.slice(at).replace(/<[^>]*>/g, ''));
  }
  for (const match of xml.matchAll(words)) {
    if (meant(match[1])) return true;
  }
  return false;
}

/**
 * The text RTF `source` shows, roughly: groups that hold no text of the
 * document's (its tables of fonts, colours and styles, pictures, and every
 * group marked as one a reader may skip) left out, control words dropped,
 * and characters written as codes counted as characters. Enough to tell
 * whether any text is there, and whether any picture is.
 */
export function rtfContent(source: string): DocumentContent {
  const skipped =
    /^(?:\*|pict|fonttbl|colortbl|stylesheet|info|listtable|listoverridetable|rsidtbl|generator|xmlnstbl|themedata|colorschememapping|latentstyles|datastore|filetbl|revtbl|header\w*|footer\w*|object|shppict|nonshppict)$/;
  let pictures = false;
  let text = false;
  // How deep the group being skipped started, or -1 while none is.
  let skipFrom = -1;
  let depth = 0;
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === '{') {
      depth += 1;
      i += 1;
      if (skipFrom === -1 && source[i] === '\\') {
        const word = /^\\(\*|[a-z]+)/.exec(source.slice(i, i + 40))?.[1] ?? '';
        if (skipped.test(word)) skipFrom = depth;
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
        const length = word?.[0].length ?? 2;
        if (word?.[1] === 'pict') pictures = true;
        // A character given by its number.
        if (skipFrom === -1 && word?.[1] === 'u' && word[2]) text = true;
        i += length;
        continue;
      }
      // A character given by its code, or a brace or backslash meant as
      // one; any other symbol is markup.
      if (skipFrom === -1 && (next === "'" || /[\\{}]/.test(next))) {
        text = true;
      }
      i += next === "'" ? 4 : 2;
      continue;
    }
    if (skipFrom === -1 && /\S/.test(c)) text = true;
    i += 1;
  }
  return { text, pictures };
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

/** What reading a part found: its text, or that it is too big to read, or
 *  that it can't be read. */
type PartRead = string | 'too-big' | null;

/** The text of `part`, inflated here, up to `MAX_PART_BYTES`. */
async function readPart(handle: FileHandle, part: ZipPart): Promise<PartRead> {
  if (
    part.uncompressedSize > MAX_PART_BYTES ||
    part.compressedSize > MAX_PART_BYTES
  ) {
    return 'too-big';
  }
  // The local header: 30 bytes, then the name and an extra field whose
  // lengths it gives.
  const header = await readAt(handle, part.headerOffset, 30);
  if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) return null;
  const start =
    part.headerOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  const data = await readAt(handle, start, part.compressedSize);
  if (data.length < part.compressedSize) return null;
  try {
    if (part.method === 0) return data.toString('utf8');
    if (part.method === 8) {
      return inflateRawSync(data, {
        maxOutputLength: MAX_PART_BYTES,
      }).toString('utf8');
    }
  } catch {
    // Damaged, or bigger than it said.
  }
  return null;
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
      if (info.size > MAX_PART_BYTES) return { text: true, pictures: true };
      const source = await readAt(handle, 0, info.size);
      return rtfContent(source.toString('latin1'));
    }
    const where = ZIP_PARTS[format];
    const parts = await zipParts(handle, info.size);
    if (!parts) return null;
    const pictures = parts.some(
      (part) => where.pictures.test(part.name) && part.uncompressedSize > 0,
    );
    let text = false;
    for (const part of parts) {
      if (text) break;
      if (!where.text.test(part.name)) continue;
      const read = await readPart(handle, part);
      if (read === 'too-big') text = true;
      else if (read !== null) text = partHasText(read, where.words);
    }
    return { text, pictures };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}
