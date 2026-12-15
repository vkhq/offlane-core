// SPDX-License-Identifier: GPL-3.0-or-later
// Tells a copy-protected book from one that can be opened, before the
// engine sees it. The engine opens some protected books without a word and
// lays out what it can't read as nonsense, so a book is looked at here
// first, and refused in plain words if it is protected:
//
// - an EPUB is protected when its META-INF/encryption.xml encrypts anything
//   but fonts (fonts are only scrambled, by a scheme anyone may undo), or it
//   carries the rights or licence file a protection scheme leaves;
// - a MOBI is protected when its first record says it is encrypted;
// - an XPS document is protected when it is wrapped in the compound file
//   that rights management keeps it in, rather than being a zip;
// - any zip (EPUB, CBZ, XPS) is locked when an entry in it is encrypted.
//
// A file is judged by what it holds, never by its name: the engine opens a
// file as what it holds, so an EPUB named as a comic is still an EPUB. It
// is read through the descriptor the job opened, so what is looked at is
// what the engine is given. No Electron import.
import { fstatSync, readSync } from 'node:fs';
import { Readable } from 'node:stream';
import { inflateRawSync } from 'node:zlib';

import yauzl from 'yauzl';

import { WorkFailure } from './context';

/** Said of a book a protection scheme keeps from being read elsewhere. */
export const PROTECTED =
  'This book is copy-protected, so Offlane can’t make it into a PDF.';
/** Said of a zip with a password on what is in it. */
export const ZIP_LOCKED =
  'This file is locked with a password, so Offlane can’t make it into a PDF.';
/** Said of a file that can't be read as the book it says it is. */
export const BOOK_UNREADABLE =
  'Offlane couldn’t read this file. It may be damaged, or not the kind of file its name says.';
/** Said of a MOBI book compressed in a way the engine can't read: by
 *  Huffman coding, as books from a shop are. */
export const MOBI_UNREADABLE =
  'This MOBI book is saved in a way Offlane can’t read. Save it as an EPUB first, and try again.';

/** The schemes that only scramble an EPUB's fonts, which the engine
 *  reads past: everything else in encryption.xml is protection. */
const FONT_SCHEMES = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#RC',
]);

/** Files only a protected EPUB has, as their schemes name them. */
const PROTECTION_FILES = new Set([
  'META-INF/rights.xml',
  'META-INF/sinf.xml',
  'META-INF/license.lcpl',
]);

/** The most an encryption.xml is read to: a book lists every file in it,
 *  but a few megabytes is any real book's. */
const MAX_ENCRYPTION_XML = 8 * 1024 * 1024;

/** The start of a compound file, as rights management wraps an XPS. */
const COMPOUND_FILE = Buffer.from([
  0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1,
]);

/** `length` bytes of the file at `position`, or fewer at its end. */
function readAt(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const got = readSync(
      fd,
      buffer,
      filled,
      length - filled,
      position + filled,
    );
    if (got === 0) break;
    filled += got;
  }
  return buffer.subarray(0, filled);
}

/** What is needed of a zip's entry to judge it and read it. */
type ZipEntry = {
  name: string;
  encrypted: boolean;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  headerOffset: number;
};

/**
 * Reads the zip for yauzl through the job's descriptor, and never closes
 * it: yauzl's own reader of a descriptor closes it when it is done, and
 * the engine reads the book through the same one after.
 */
class DescriptorReader extends yauzl.RandomAccessReader {
  constructor(private fd: number) {
    super();
  }

  override _readStreamForRange(start: number, end: number): Readable {
    return Readable.from([readAt(this.fd, start, end - start)]);
  }
}

/**
 * The entries of the zip open at `fd`, `size` bytes long, as its central
 * directory lists them; null if it isn't a zip that can be read, which the
 * engine is then left to say.
 */
function zipEntries(fd: number, size: number): Promise<ZipEntry[] | null> {
  return new Promise((resolve) => {
    yauzl.fromRandomAccessReader(
      new DescriptorReader(fd),
      size,
      { lazyEntries: true, autoClose: false, decodeStrings: true },
      (error, zipfile) => {
        if (error || !zipfile) {
          resolve(null);
          return;
        }
        const entries: ZipEntry[] = [];
        let ended = false;
        const end = (value: ZipEntry[] | null) => {
          if (ended) return;
          ended = true;
          zipfile.close();
          resolve(value);
        };
        zipfile.on('error', () => end(null));
        zipfile.on('end', () => end(entries));
        zipfile.on('entry', (entry: yauzl.Entry) => {
          entries.push({
            name: entry.fileName,
            // Bit 0 of the flags: the entry's data is encrypted.
            encrypted: (entry.generalPurposeBitFlag & 1) !== 0,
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

/**
 * The bytes of a small `entry`, read here rather than through the zip
 * reader's streams; null for one too big, stored in a way other than the
 * two every zip uses, or damaged.
 */
function readEntry(fd: number, entry: ZipEntry, most: number): Buffer | null {
  if (entry.uncompressedSize > most || entry.compressedSize > most) return null;
  // The local header: 30 bytes, then the name and an extra field whose
  // lengths it gives.
  const header = readAt(fd, entry.headerOffset, 30);
  if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) return null;
  const start =
    entry.headerOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  const data = readAt(fd, start, entry.compressedSize);
  if (data.length < entry.compressedSize) return null;
  try {
    if (entry.method === 0) return data;
    if (entry.method === 8) {
      return inflateRawSync(data, { maxOutputLength: most });
    }
  } catch {
    // Damaged: the engine is left to say so.
  }
  return null;
}

/** The algorithms encryption.xml names, each once. */
export function encryptionAlgorithms(xml: string): string[] {
  const found = new Set<string>();
  const method =
    /<(?:[\w.-]+:)?EncryptionMethod\b[^>]*?\bAlgorithm\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of xml.matchAll(method)) {
    found.add((match[1] ?? match[2] ?? '').trim());
  }
  return [...found];
}

/** Whether an EPUB whose encryption.xml says `xml` protects more than its
 *  fonts. One that names no algorithm it can be judged by is protected. */
export function protectsMoreThanFonts(xml: string): boolean {
  if (!/EncryptedData\b/.test(xml)) return false;
  const algorithms = encryptionAlgorithms(xml);
  return (
    algorithms.length === 0 ||
    algorithms.some((algorithm) => !FONT_SCHEMES.has(algorithm))
  );
}

/** Whether a zip holding `entries` is a book: an EPUB, or something else
 *  packed as one is, which the engine may open as one whatever its name. */
const isBookZip = (entries: readonly ZipEntry[]) =>
  entries.some(
    (entry) =>
      entry.name === 'mimetype' || entry.name === 'META-INF/container.xml',
  );

/** Refuses the zip at `fd` if it is protected, locked, or can't be read
 *  far enough to tell. */
async function checkZip(fd: number, size: number) {
  const entries = await zipEntries(fd, size);
  // The engine needs the same list of what is in the zip to open it, so
  // a zip without one is damaged; and one it could read where this can't
  // can't be judged.
  if (!entries) throw new WorkFailure(BOOK_UNREADABLE);
  if (entries.some((entry) => PROTECTION_FILES.has(entry.name))) {
    throw new WorkFailure(PROTECTED);
  }
  const list = entries.find(
    (entry) => entry.name === 'META-INF/encryption.xml',
  );
  if (list) {
    if (list.encrypted) throw new WorkFailure(PROTECTED);
    const bytes = readEntry(fd, list, MAX_ENCRYPTION_XML);
    // A list that can't be read can't be judged: it is taken as the
    // protection it most likely is.
    if (!bytes || protectsMoreThanFonts(bytes.toString('utf8'))) {
      throw new WorkFailure(PROTECTED);
    }
  }
  if (entries.some((entry) => entry.encrypted)) {
    throw new WorkFailure(isBookZip(entries) ? PROTECTED : ZIP_LOCKED);
  }
}

/**
 * Refuses the MOBI at `fd`, whose first 86 bytes are `head`, if it is
 * encrypted, or compressed by Huffman coding, as books from a shop are. One too short or too
 * odd to judge is left to the engine, which can't read it either.
 */
function checkMobi(fd: number, size: number, head: Buffer) {
  // A Palm database: 78 bytes, then eight for each record, the first
  // giving where record 0 starts.
  if (head.length < 86 || head.readUInt16BE(76) < 1) return;
  const first = head.readUInt32BE(78);
  if (first + 16 > size) return;
  // Record 0 starts with the book's header: its compression, then its
  // encryption 12 bytes in.
  const record = readAt(fd, first, 16);
  if (record.length < 16) return;
  if (record.readUInt16BE(12) !== 0) throw new WorkFailure(PROTECTED);
  // 1 is none and 2 the book's own; 17480 Huffman coding, which the engine
  // can't read.
  if (record.readUInt16BE(0) === 17480) throw new WorkFailure(MOBI_UNREADABLE);
}

/** Bytes 60 to 68 of a Palm database: its type and creator. */
const PALM_BOOKS = new Set(['BOOKMOBI', 'TEXtREAd']);

/**
 * Throws, in words for the person, if the file open at `fd` is a
 * copy-protected or locked book. It is told by what it holds, not by its
 * name, as the engine opens a file by what it holds too. Anything else is
 * let by, for the engine to open or fail on.
 */
export async function checkUnprotected(fd: number): Promise<void> {
  const { size } = fstatSync(fd);
  const head = readAt(fd, 0, 86);
  if (head.subarray(0, COMPOUND_FILE.length).equals(COMPOUND_FILE)) {
    throw new WorkFailure(PROTECTED);
  }
  // A zip starts with an entry, or, empty, with the end of its list.
  const signature = head.length >= 4 ? head.readUInt32LE(0) : 0;
  if (signature === 0x04034b50 || signature === 0x06054b50) {
    return checkZip(fd, size);
  }
  if (head.length >= 68 && PALM_BOOKS.has(head.toString('latin1', 60, 68))) {
    checkMobi(fd, size, head);
  }
}
