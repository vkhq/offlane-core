// SPDX-License-Identifier: GPL-3.0-or-later
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

import {
  type ConvertDocumentResult,
  type DocumentConvertFrom,
  type LeftOutWhy,
  convertDocument,
  defineHandler,
  documentConvertKind,
} from '../../backend';
import { compoundStreamNames } from './compound';
import { FORMATS, isDocumentFormat, options } from './options';

/** What each kind of document read is called, in what is said of one. */
const KIND_NAMES: Record<DocumentConvertFrom, string> = {
  docx: 'a Word document',
  odt: 'an OpenDocument file',
  rtf: 'an RTF file',
  html: 'a web page',
  md: 'a Markdown file',
  epub: 'an EPUB book',
  txt: 'a text file',
  ipynb: 'a notebook',
  rst: 'a reStructuredText file',
  org: 'an Org file',
  tex: 'a LaTeX file',
};

/** Said when the Format isn't one it makes. */
export const UNKNOWN_FORMAT = 'Convert Document can’t make that format.';

/** Said of a file of a kind it doesn't read. */
export const CANT_READ = 'Convert Document can’t read this kind of file.';

/** Said of a document already in the format chosen. */
export const alreadyIn = (name: string, kind: DocumentConvertFrom) =>
  `${name} is already ${KIND_NAMES[kind]}. Choose another format under Format.`;

/** Said of a file named as a document that is really a PDF. Convert PDF
 *  takes a file by its name, so it must be renamed first. */
export const reallyPdf = (name: string, kind: DocumentConvertFrom) =>
  `${name} is really a PDF, not ${KIND_NAMES[kind]}. Rename it to end in .pdf, then use Convert PDF.`;

/** Said of a file named as a document that is really a picture. Extract
 *  Text takes a file by its name, so it must be renamed first. */
export const reallyPicture = (name: string, kind: DocumentConvertFrom) =>
  `${name} is really a picture, not ${KIND_NAMES[kind]}, so it has no text to convert. Rename it as the picture it is, then Extract Text can read the words in it.`;

/** Said of a file named as a document that is really an Office document
 *  of the kind made before 2007, which the converter doesn't read. */
export const reallyOldOffice = (name: string) =>
  `${name} is really an older Office document, which can’t be converted here. Save it as a Word document (.docx) first.`;

/** Said of a newer Office document locked with a password, which comes
 *  as a compound file holding its real document encrypted. */
export const lockedByPassword = (name: string) =>
  `${name} is protected by a password. Open it in Word, remove the password, and try again.`;

/** Said of a document whose pages were laid out: what flows comes over,
 *  how its pages looked doesn't. */
export const PAGE_DESIGN =
  'Page design isn’t kept: headers, footers, columns and exact fonts are left out.';

/** Said of LaTeX source, which is read rather than typeset. */
export const LATEX_AS_TEXT =
  'LaTeX is read as text, not typeset, so its maths and layout may not come out as they would print.';

/** Said of a document made into plain text. */
export const TEXT_ONLY =
  'Saved as plain text: formatting and pictures are left out.';

/** Said of HTML or Markdown whose pictures were put beside it. */
export const picturesBeside = (folder: string) =>
  `Its pictures are in the folder “${folder}” beside it.`;

/** The most pictures named in a note; the rest are counted. */
const NAMED_PICTURES = 5;

/** What is said of pictures left out for each reason: of one, and of
 *  several. */
const LEFT_OUT: Record<LeftOutWhy, [string, string]> = {
  missing: ['isn’t there', 'aren’t there'],
  unreadable: ['couldn’t be read', 'couldn’t be read'],
  'not-picture': ['isn’t a picture', 'aren’t pictures'],
  outside: [
    'is outside the document’s folder',
    'are outside the document’s folder',
  ],
  hidden: [
    'is in a hidden or Library folder',
    'are in hidden or Library folders',
  ],
};

/** Said of the pictures a document links to that were left out for
 *  `why`, by their files' names: a few named, the rest counted. */
export function picturesLeftOut(
  why: LeftOutWhy,
  names: readonly string[],
): string {
  const quoted = names.slice(0, NAMED_PICTURES).map((name) => `“${name}”`);
  const more = names.length - quoted.length;
  const [one, several] = LEFT_OUT[why];
  if (names.length === 1) return `${quoted[0]} ${one}, so it was left out.`;
  const list =
    more > 0
      ? `${quoted.join(', ')} and ${more} more`
      : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
  return `${list} ${several}, so they were left out.`;
}

/** Said of a document with more pictures, or bigger ones, than are put
 *  into one. */
export const PICTURES_TOO_MUCH =
  'Some pictures were left out to keep the file small.';

/** Said of a document whose pictures couldn't be brought in, so it was
 *  made without them. */
export const PICTURES_FAILED =
  'Its pictures couldn’t be brought in, so they were left out.';

/** Said of a document that links to pictures on the web. */
export const PICTURES_ON_WEB =
  'Pictures on the web are left out: nothing is downloaded.';

/** Said of a document too long for its pictures to be looked for. */
export const PICTURES_NOT_LOOKED =
  'This document is too long for its pictures to be brought in, so they’re left out.';

/** The kinds whose pages were laid out by whoever made them. */
const LAID_OUT: readonly DocumentConvertFrom[] = [
  'docx',
  'odt',
  'rtf',
  'epub',
  'html',
];

/** What a file really is, by its first bytes, when that is a kind no
 *  document is: a PDF, a picture or an older Office document. Null for
 *  anything else, which the converter reads or says it can't. */
export function disguisedAs(
  start: Uint8Array,
): 'pdf' | 'picture' | 'old-office' | null {
  const bytes = Buffer.from(start);
  const text = bytes.toString('latin1');
  if (text.startsWith('%PDF-')) return 'pdf';
  if (
    text.startsWith('\x89PNG\r\n\x1a\n') ||
    text.startsWith('\xff\xd8\xff') ||
    text.startsWith('GIF87a') ||
    text.startsWith('GIF89a') ||
    text.startsWith('II*\0') ||
    text.startsWith('MM\0*') ||
    (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') ||
    (text.slice(4, 8) === 'ftyp' &&
      [
        'heic',
        'heix',
        'hevc',
        'heim',
        'heis',
        'mif1',
        'msf1',
        'avif',
        'avis',
      ].includes(text.slice(8, 12)))
  ) {
    return 'picture';
  }
  if (text.startsWith('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1')) return 'old-office';
  return null;
}

/** What a file named as a document really is, if that is a kind no
 *  document is (see disguisedAs), or a compound file locked with a
 *  password. */
export type Disguise = ReturnType<typeof disguisedAs> | 'locked';

/** What `file` really is, by its first bytes, and for a compound file by
 *  the streams in it: one holding an EncryptedPackage is a newer Office
 *  document locked with a password, any other an older one. Opened without
 *  waiting on a pipe; null if it isn't a plain file, or can't be read,
 *  which the converter says. */
async function disguiseOf(file: string): Promise<Disguise> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return null;
  try {
    if (!(await handle.stat()).isFile()) return null;
    const start = Buffer.alloc(16);
    const { bytesRead } = await handle.read(start, 0, start.length, 0);
    const found = disguisedAs(start.subarray(0, bytesRead));
    if (found !== 'old-office') return found;
    const streams = await compoundStreamNames(async (position, length) => {
      const part = Buffer.alloc(length);
      const { bytesRead: got } = await handle.read(part, 0, length, position);
      return part.subarray(0, got);
    }).catch(() => null);
    return streams?.has('EncryptedPackage') ? 'locked' : 'old-office';
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** What the person is told of a document made from `from` into `to`, in
 *  one line, if anything. */
function notesFor(
  from: DocumentConvertFrom,
  to: string,
  { pictures, picturesLeftOut: leftOut }: ConvertDocumentResult,
): string[] {
  const notes: string[] = [];
  if (to === 'txt') notes.push(TEXT_ONLY);
  else if (LAID_OUT.includes(from)) notes.push(PAGE_DESIGN);
  if (from === 'tex') notes.push(LATEX_AS_TEXT);
  if (pictures) notes.push(picturesBeside(path.basename(pictures)));
  if (leftOut?.failed) notes.push(PICTURES_FAILED);
  if (leftOut?.notLooked) notes.push(PICTURES_NOT_LOOKED);
  for (const why of Object.keys(LEFT_OUT) as LeftOutWhy[]) {
    const names = (leftOut?.left ?? [])
      .filter((picture) => picture.why === why)
      .map((picture) => picture.name);
    if (names.length > 0) notes.push(picturesLeftOut(why, names));
  }
  if (leftOut?.tooMuch) notes.push(PICTURES_TOO_MUCH);
  if (leftOut?.web) notes.push(PICTURES_ON_WEB);
  return notes;
}

/**
 * Makes a document into the format under Format, by the document
 * converter, downloaded in Settings › Engines, and saves it as a new file
 * named after it. Word, OpenDocument, RTF, HTML, Markdown, EPUB, plain
 * text, notebooks, reStructuredText, Org and LaTeX are read; the first
 * seven are made. Pictures stay inside the formats that hold them, and go
 * in a folder beside HTML and Markdown; those a text document links to
 * are brought into the formats that hold them, from the document's own
 * folder, and any left out are named in its note, with why. What can't come with it (a page's
 * design, LaTeX typeset) is said in its note. A file named as a document
 * that is really a PDF, a picture or an older Office document, one locked
 * with a password, or an empty one, is told so plainly before any work.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values, signal } = context;
    const { format } = values;
    if (!isDocumentFormat(format)) throw new Error(UNKNOWN_FORMAT);
    const to = FORMATS[format];
    const name = path.basename(input);
    const from = documentConvertKind(name);
    if (!from) throw new Error(CANT_READ);
    // Read by kind, so a .htm page is already HTML.
    if (from === to) {
      throw new Error(alreadyIn(name, from));
    }
    // A file that is really another kind is said to be, rather than
    // refused as damaged; an empty one, by the converter.
    switch (await disguiseOf(input)) {
      case 'pdf':
        throw new Error(reallyPdf(name, from));
      case 'picture':
        throw new Error(reallyPicture(name, from));
      case 'old-office':
        throw new Error(reallyOldOffice(name));
      case 'locked':
        throw new Error(lockedByPassword(name));
    }
    if (signal.aborted) return;

    context.progress(null);
    // The document converter is the Engine option's only engine, which
    // the queue has checked is downloaded.
    const out = context.outputPath('', to);
    // Its work folder and its pictures' folder are the queue's to keep or
    // take away, with the document.
    const result = await convertDocument(path.resolve(input), out, {
      signal,
      ...(context.claimFolder && { claimFolder: context.claimFolder }),
    });
    if (signal.aborted) return;
    const notes = notesFor(from, to, result);
    if (notes.length > 0) context.note(notes.join(' '));
  },
});
