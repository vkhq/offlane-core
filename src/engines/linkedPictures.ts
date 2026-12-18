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
// names. What can't be brought is named, for the person to be told.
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

/** The most bytes all of a document's pictures may have together: each
 *  is put in as text, a third bigger, and the converter's memory has a
 *  ceiling. */
export const MAX_LINKED_BYTES = 64 * 1024 * 1024;

/** What became of the pictures a document links to. */
export type BroughtPictures = {
  /** Those copied into the folder, for the worker to put in. */
  linked: LinkedPicture[];
  /** The names of the files of those that couldn't be: not there, not to
   *  be read, not a picture, or not to be brought. */
  missing: string[];
  /** Whether any were on the web, which is never reached. */
  web: boolean;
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

/** Whether the file at `file` is a place a picture may be brought from:
 *  inside `root`, and nowhere hidden or a Library folder from there. */
function mayBring(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    bringable(relative)
  );
}

/** Reads the picture at `file`, a path already checked with every link
 *  followed, through one handle: a plain file, with one name, no longer
 *  than `room`, that the path still leads to once open, so a folder on the
 *  way swapped for a link meanwhile isn't followed. Null if it isn't. */
async function readPicture(file: string, room: number): Promise<Buffer | null> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    // A file with another name somewhere else could be one from a place
    // no picture may be brought from, whatever this name says.
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size === 0 ||
      info.size > Math.min(room, MAX_LINKED_PICTURE_BYTES)
    ) {
      return null;
    }
    const [now, there] = await Promise.all([realpath(file), lstat(file)]);
    if (now !== file || there.dev !== info.dev || there.ino !== info.ino) {
      return null;
    }
    const bytes = await handle.readFile();
    return bytes.length === info.size ? bytes : null;
  } catch {
    return null;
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
  const brought: BroughtPictures = { linked: [], missing: [], web: false };
  const missing = new Set<string>();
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
        missing.add(shownName(target));
        continue;
      }
    } else {
      // Data written into the document, which pandoc reads itself, or an
      // address of some other kind, which is never reached.
      if (WEB.has(scheme)) brought.web = true;
      continue;
    }
    const real = await realpath(lexical).catch(() => null);
    if (
      real === null ||
      !mayBring(from, lexical) ||
      !mayBring(root, real) ||
      !EXTENSIONS.has(path.extname(lexical).toLowerCase()) ||
      !EXTENSIONS.has(path.extname(real).toLowerCase())
    ) {
      missing.add(shownName(lexical));
      continue;
    }
    const copied = copies.get(real);
    if (copied) {
      brought.linked.push({ target, ...copied });
      continue;
    }
    const picture = await readPicture(real, MAX_LINKED_BYTES - bytes);
    const sniffed = picture ? sniffImage(picture.subarray(0, 512)) : null;
    const type = sniffed ? TYPES[sniffed] : undefined;
    if (!picture || !type) {
      missing.add(shownName(lexical));
      continue;
    }
    const name = linkedPictureName(copies.size + 1);
    await writeFile(path.join(folder, name), picture, { flag: 'wx' });
    bytes += picture.length;
    copies.set(real, { name, type });
    brought.linked.push({ target, name, type });
  }
  brought.missing = [...missing];
  return brought;
}

/** Marks without which a document of each kind links no picture: a quick
 *  look that spares a long one with none being read twice. What pandoc
 *  reads decides which it links. */
const MARKS: Record<string, readonly string[]> = {
  md: ['!['],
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
