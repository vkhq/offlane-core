// SPDX-License-Identifier: GPL-3.0-or-later
//
// The pictures a text document links to (Markdown, HTML, reStructuredText,
// Org, LaTeX), brought into its conversion's folder for the document
// converter to put into a kind that holds its pictures, such as Word (see
// pandoc.ts). pandoc itself reads nothing but its input: it says which
// pictures the document links to, and this file decides which of them it
// may have.
//
// A link is read as pandoc reads one: a path, relative to the document's
// folder or absolute, with any %-escapes read, or a file: address. Anything
// on the web is never fetched; a picture written into the document as data
// is already there. A file is brought only if it is inside the document's
// own folder, by its path as written and by the file a link leads to, and
// not in a hidden folder or file, or a Library folder, inside it; a picture
// by its name and by its bytes, of a type Word and the others show; and a
// plain file, with no other name on the disk. These are the rules pages
// printed into a PDF follow (see ../pdf/worker/linked.ts). A document an
// AI app hands over lies in a folder the person gave it, and the converter
// isn't told who started a run, so a document can't carry the person's
// other pictures, or keys or another app's files, out with it, whatever it
// names. What can't be brought is named, with why (outside the folder,
// hidden, not a picture, or not to be read), for the person to be told;
// one too big to put in is counted, not named.
//
// No Electron import, so tests load it under plain Node.
import { constants } from 'node:fs';
import { lstat, open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sniffImage } from '../images/formats';
import { bringable } from '../pdf/worker/linked';
import {
  type LinkedPicture,
  MAX_LINKED_BYTES,
  MAX_LINKED_PICTURE_BYTES,
  MAX_LINKED_PICTURES,
  linkedPictureName,
} from './pandocWorker';

/** The extensions of pictures put into a document. */
const EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
  '.webp',
  '.svg',
]);

/** Each picture type put in, by what its bytes are. */
const TYPES: Partial<
  Record<NonNullable<ReturnType<typeof sniffImage>>, string>
> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

/** Why a picture a document links to was left out: nothing is at its
 *  path; it can't be read; it isn't a picture; it is outside the
 *  document's folder (or, with another name on the disk, may be); or it is
 *  in a hidden or Library folder inside it. */
export type LeftOutWhy =
  | 'missing'
  | 'unreadable'
  | 'not-picture'
  | 'outside'
  | 'hidden';

/** A picture left out, by its file's name, and why. */
export type LeftOutPicture = { name: string; why: LeftOutWhy };

/** What became of the pictures a document links to. */
export type BroughtPictures = {
  /** Those copied into the folder, for the worker to put in. */
  linked: LinkedPicture[];
  /** Those that couldn't be, each once, in the document's order. */
  left: LeftOutPicture[];
  /** Whether any were on the web, which is never reached. */
  web: boolean;
  /** Whether any were left out to keep the document small: one bigger
   *  than a picture may be, or past what all of them may be together. */
  tooMuch: boolean;
};

/** A scheme at the start of a link, such as "https:" or "data:". */
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

/** The schemes of the web. */
const WEB = new Set(['http', 'https', 'ftp']);

/** `text` with its %-escapes read as UTF-8, as pandoc reads a path; as it
 *  is if they aren't. */
function unescape(text: string): string {
  if (!text.includes('%')) return text;
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** What can’t be shown on one line, or would turn words around,
 *  such as a right-to-left mark making "gnp.exe" read "exe.png". */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** A name for the person: the file's own name, without what can't be
 *  shown plainly on one line, and not too long. */
function shownName(file: string): string {
  const name = path.basename(file).replace(UNPRINTABLE, '');
  const chars = Array.from(name || file.replace(UNPRINTABLE, ''));
  return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : chars.join('');
}

/** Where the file at `file` is: inside `root` and a place a picture may
 *  be brought from; inside it, but hidden or in a Library folder; or
 *  outside it. */
function placeOf(root: string, file: string): 'ok' | 'hidden' | 'outside' {
  const relative = path.relative(root, file);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return 'outside';
  }
  return bringable(relative) ? 'ok' : 'hidden';
}

/** Whether a path failed to resolve because nothing is there: no such
 *  file, or a file where a folder on the way should be. */
const gone = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** A picture read, with its type; or why it wasn't. */
type Read =
  | { bytes: Buffer; type: string }
  | { why: LeftOutWhy }
  | { tooMuch: true };

/** The first bytes read of a picture, to tell its type before the rest. */
const START_BYTES = 512;

/** Reads the picture at `file`, a path already checked with every link
 *  followed, through one handle: a plain file, with one name, that the
 *  path still leads to once open, so a folder on the way swapped for a
 *  link meanwhile isn't followed; a picture by its first bytes, read
 *  before the rest; and no longer than a picture may be, or `room`. */
async function readPicture(file: string, room: number): Promise<Read> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return { why: 'unreadable' };
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return { why: 'unreadable' };
    // A file with another name somewhere else could be one from outside
    // the document's folder, whatever this name says.
    if (info.nlink !== 1) return { why: 'outside' };
    const [now, there] = await Promise.all([realpath(file), lstat(file)]);
    if (now !== file || there.dev !== info.dev || there.ino !== info.ino) {
      return { why: 'unreadable' };
    }
    const start = Buffer.alloc(Math.min(START_BYTES, info.size));
    const { bytesRead } = await handle.read(start, 0, start.length, 0);
    const sniffed = sniffImage(start.subarray(0, bytesRead));
    const type = sniffed ? TYPES[sniffed] : undefined;
    if (!type) return { why: 'not-picture' };
    if (info.size > Math.min(room, MAX_LINKED_PICTURE_BYTES)) {
      return { tooMuch: true };
    }
    const bytes = await handle.readFile();
    return bytes.length === info.size ? { bytes, type } : { why: 'unreadable' };
  } catch {
    return { why: 'unreadable' };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Copies into `folder` the pictures the document `input` links to by
 * `targets`, as pandoc found them in it, that may be brought, each under a
 * plain name. Says which couldn't be, by their files' names.
 */
export async function bringPictures(
  targets: readonly string[],
  input: string,
  folder: string,
  signal?: AbortSignal,
): Promise<BroughtPictures> {
  const brought: BroughtPictures = {
    linked: [],
    left: [],
    web: false,
    tooMuch: false,
  };
  const left = new Map<string, LeftOutWhy>();
  const leave = (file: string, why: LeftOutWhy) => {
    const name = shownName(file);
    if (!left.has(name)) left.set(name, why);
  };
  const from = path.dirname(input);
  const root = await realpath(from).catch(() => from);
  /** Each file brought, by where it really is: one copy for all its
   *  links. */
  const copies = new Map<string, { name: string; type: string }>();
  let bytes = 0;
  for (const target of targets.slice(0, MAX_LINKED_PICTURES)) {
    if (signal?.aborted) break;
    const scheme = SCHEME.exec(target)?.[1].toLowerCase();
    let lexical: string;
    if (scheme === undefined) {
      lexical = path.resolve(from, unescape(target));
    } else if (scheme === 'file') {
      try {
        lexical = fileURLToPath(target);
      } catch {
        // An address on another machine.
        leave(target, 'outside');
        continue;
      }
    } else {
      // Data written into the document, which pandoc reads itself, or an
      // address of some other kind, which is never reached.
      if (WEB.has(scheme)) brought.web = true;
      continue;
    }
    // Judged by the path as written first, so a picture outside the
    // folder is said to be, whether or not it is there.
    const written = placeOf(from, lexical);
    if (written !== 'ok') {
      leave(lexical, written);
      continue;
    }
    const real = await realpath(lexical).catch((error: unknown) =>
      gone(error) ? ('missing' as const) : null,
    );
    // Nothing there is said plainly: the person may have moved or renamed
    // it, which "couldn't be read" wouldn't tell them.
    if (real === 'missing' || real === null) {
      leave(lexical, real ?? 'unreadable');
      continue;
    }
    const place = placeOf(root, real);
    if (place !== 'ok') {
      leave(lexical, place);
      continue;
    }
    if (
      !EXTENSIONS.has(path.extname(lexical).toLowerCase()) ||
      !EXTENSIONS.has(path.extname(real).toLowerCase())
    ) {
      leave(lexical, 'not-picture');
      continue;
    }
    const copied = copies.get(real);
    if (copied) {
      brought.linked.push({ target, ...copied });
      continue;
    }
    const read = await readPicture(real, MAX_LINKED_BYTES - bytes);
    if ('tooMuch' in read) {
      brought.tooMuch = true;
      continue;
    }
    if ('why' in read) {
      leave(lexical, read.why);
      continue;
    }
    const name = linkedPictureName(copies.size + 1);
    await writeFile(path.join(folder, name), read.bytes, { flag: 'wx' });
    bytes += read.bytes.length;
    copies.set(real, { name, type: read.type });
    brought.linked.push({ target, name, type: read.type });
  }
  brought.left = [...left].map(([name, why]) => ({ name, why }));
  return brought;
}

/** Marks without which a document of each kind links no picture: a quick
 *  look that spares a long one with none being read twice. What pandoc
 *  reads decides which it links. */
const MARKS: Record<string, readonly string[]> = {
  md: ['![', '<img'],
  html: ['<img'],
  rst: ['image::', 'figure::'],
  org: ['[['],
  tex: ['\\includegraphics'],
};

/** Whether `text`, a document of kind `from`, may link a picture. */
export function mayLinkPictures(from: string, text: string): boolean {
  const marks = MARKS[from];
  if (!marks) return false;
  const lower = text.toLowerCase();
  return marks.some((mark) => lower.includes(mark));
}
