// What a PDF says about itself beside its pages, read for the person to see
// first, and taken out of a new copy as they choose.
//
// Reading (`foundIn`) looks at the document's details (its Info dictionary
// and its XMP packet), at the files attached to it, at each page's comments
// and their authors, at private data the software that made it kept, and at
// how many versions the file holds. Only words for the person go back, and
// main checks their shape before a page sees them.
//
// Removing works on the open document and then writes it whole, never as
// an update on the old file, with objects nothing uses left out: so every
// earlier version goes too, and with it anything removed from the latest.
// The XMP packet goes as a whole whenever any detail goes, as it holds a
// copy of all of them; whatever of it is kept is put in the plain details
// first, so nothing the person kept is lost with it.
//
// The new copy is opened again and read the same way before it is given
// its name: anything that should have gone and hasn't, or anything kept
// that is missing, and the copy is deleted and the job fails.
//
// No Electron import, so tests load it under plain Node.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  CHECKED_GONE,
  COMMENT_TYPES,
  type ChosenKind,
  DETAIL_KINDS,
  INFO_KEYS,
  MAX_VALUES,
  MAX_XMP,
  type MetadataChoice,
  type MetadataFound,
  NOTHING_TO_REMOVE,
  NOT_ALL_GONE,
  STANDARD_INFO_KEYS,
  dropsXmp,
  hasToRemove,
  holds,
  pdfDate,
  toPdfDate,
  valuesTold,
  xmpDate,
  xmpOther,
  xmpValues,
  XMP_PROPERTIES,
} from '../../../shared/pdf/metadata';
import { CANCELLED, type PdfJobResult } from '../messages';
import { type AskWork, type JobWork, WorkFailure } from './context';
import { type EngineDocument, openPdf } from './engine';
import { pageSizes } from './lock';
import { heldDocument } from './open';
import { openWhole } from './room';
import { type Size, verifySaved } from './verify';
import {
  NOT_SAVED,
  isOutOfMemory,
  stopIfCancelled,
  tooBigInstead,
  writeChecked,
} from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocument['newDictionary']>;

/** What the new file is called in the job's folder; main names it for the
 *  person. */
const RESULT = 'clean.pdf';

/** How many pages are read between letting messages through. */
const PAGES_BETWEEN_BREATHS = 100;
/** How many objects are looked at between checks that the job is still
 *  wanted. */
const OBJECTS_BETWEEN_CHECKS = 5_000;
/** The most of a compressed XMP packet that is unpacked to be read: a few
 *  bytes packed can stand for a great many, so a big one is told of
 *  without reading it. */
const MAX_PACKED_XMP = 64 * 1024;
/** The most attachments named. */
const MAX_NAMES = 20;
/** The most annotations on one page that are read to be told of. */
const MAX_READ_ANNOTS = 10_000;

/** Said of an XMP packet that couldn't be read, or holds nothing known. */
export const XMP_DETAILS = 'Details kept as XMP';
/** Said of details kept on pages rather than the document. */
export const PAGE_DETAILS = 'Details on pages';

/** Said when a document couldn't be read for its metadata. */
const UNREADABLE = 'This PDF’s metadata couldn’t be read.';

const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** `read()`, or `fallback` if reading fails: a damaged part of a file
 *  is read as having nothing in it. */
function fact<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The name `object` holds, or ''. */
const nameOf = (object: PdfObject) =>
  fact(() => (object.isName() ? object.asName() : ''), '');

/** The text `object` holds, or ''. */
const textOf = (object: PdfObject) =>
  fact(() => (object.isString() ? object.asString() : ''), '');

/** The document's Info dictionary, or null. */
function infoOf(pdf: PdfDocument): PdfObject | null {
  return fact(() => {
    const info = pdf.getTrailer().get('Info');
    return info.isDictionary() ? info : null;
  }, null);
}

/** The value `key` has in the document's details, or ''. */
const infoValue = (pdf: PdfDocument, key: string) =>
  fact(() => pdf.getMetaData(`info:${key}`) ?? '', '');

/** The keys in the document's details that are someone's own. */
function ownKeys(info: PdfObject | null): string[] {
  if (!info) return [];
  const keys: string[] = [];
  fact(() => {
    info.forEach((_value, key) => {
      const name = String(key);
      if (!STANDARD_INFO_KEYS.includes(name)) keys.push(name);
    });
  }, undefined);
  return keys;
}

/** The text of the XMP packet in `holder`'s /Metadata, '' if it has
 *  none, or null if it has one too big or broken to read. */
function xmpOf(holder: PdfObject): string | null {
  const stream = fact(() => holder.get('Metadata'), null);
  if (!stream || !fact(() => stream.isStream(), false)) {
    return stream && !fact(() => stream.isNull(), true) ? null : '';
  }
  return fact(() => {
    const filter = stream.get('Filter');
    let text: string;
    if (filter.isNull()) {
      // Read whole, so only one of a size an XMP packet could be.
      const length = stream.get('Length');
      if (!length.isNumber() || length.asNumber() > MAX_XMP * 4) return null;
      const raw = stream.readRawStream();
      try {
        text = raw.asString();
      } finally {
        raw.destroy();
      }
    } else {
      const length = stream.get('Length');
      if (!length.isNumber() || length.asNumber() > MAX_PACKED_XMP) {
        return null;
      }
      const unpacked = stream.readStream();
      try {
        text = unpacked.asString();
      } finally {
        unpacked.destroy();
      }
    }
    return text.slice(0, MAX_XMP);
  }, null);
}

/** What one XMP packet holds of each detail. */
function xmpFound(xml: string) {
  const of = (properties: readonly string[]) =>
    properties.flatMap((property) => xmpValues(xml, property));
  const dates = of(XMP_PROPERTIES.dates).flatMap((text) => {
    const iso = xmpDate(text);
    return iso ? [iso] : [];
  });
  return {
    author: of(XMP_PROPERTIES.author),
    title: of(XMP_PROPERTIES.title),
    software: of(XMP_PROPERTIES.software),
    dates,
    other: xmpOther(xml),
  };
}

/** The kinds of annotation that are attachments on a page. */
const ATTACHMENT_TYPES = ['FileAttachment'];
/** Annotations that aren't anyone's comment: their /T is a field's name,
 *  or they have none. */
const NOT_COMMENTS = ['Widget', 'Link'];

/** What a page's annotations hold: comments, attachments, and the names
 *  of the people who made them. */
function annotationsOf(page: PdfObject) {
  let comments = 0;
  let attachments = 0;
  const authors: string[] = [];
  const annots = fact(() => page.get('Annots'), null);
  if (!annots || !fact(() => annots.isArray(), false)) {
    return { comments, attachments, authors };
  }
  // A page with a great many is counted only so far, so a hostile file
  // can't hold the reader; removing goes through every one.
  const count = Math.min(
    fact(() => annots.length, 0),
    MAX_READ_ANNOTS,
  );
  for (let at = 0; at < count; at++) {
    const annot = fact(() => annots.get(at), null);
    if (!annot || !fact(() => annot.isDictionary(), false)) continue;
    const type = nameOf(fact(() => annot.get('Subtype'), annot));
    // A pop-up shows another comment's text: it is removed with the
    // comments, but isn't one of its own.
    if (COMMENT_TYPES.includes(type) && type !== 'Popup') comments++;
    if (ATTACHMENT_TYPES.includes(type)) attachments++;
    if (!NOT_COMMENTS.includes(type) && authors.length < MAX_VALUES) {
      const author = textOf(fact(() => annot.get('T'), annot));
      if (author) authors.push(author);
    }
  }
  return { comments, attachments, authors };
}

/** The names of the software whose private data `holder` keeps in its
 *  /PieceInfo. */
function pieceNames(holder: PdfObject): string[] {
  const pieces = fact(() => holder.get('PieceInfo'), null);
  if (!pieces || !fact(() => pieces.isDictionary(), false)) return [];
  const names: string[] = [];
  fact(() => pieces.forEach((_value, key) => names.push(String(key))), null);
  return names.length > 0 ? names : ['an app'];
}

/** Words for the private data an app keeps. */
const pieceWords = (name: string) => `Private data from ${name}`;

/**
 * What `pdf` holds of each kind of metadata, as told to the person. Pages
 * are read a few at a time, letting messages through between, so a stop
 * is heard; `signal` stops it.
 */
export async function foundIn(
  pdf: PdfDocument,
  signal?: AbortSignal,
): Promise<MetadataFound> {
  const root = fact(() => pdf.getTrailer().get('Root'), null);
  const info = infoOf(pdf);
  const values = (keys: readonly string[]) =>
    keys.map((key) => infoValue(pdf, key));

  const author = values(INFO_KEYS.author);
  const title = values(INFO_KEYS.title);
  const software = values(INFO_KEYS.software);
  const dates = values(INFO_KEYS.dates).flatMap((text) => {
    const iso = text ? pdfDate(text) : null;
    return iso ? [iso] : [];
  });
  const other = ownKeys(info);

  if (root) {
    const xml = xmpOf(root);
    if (xml === null) {
      other.push(XMP_DETAILS);
    } else if (xml) {
      const xmp = xmpFound(xml);
      author.push(...xmp.author);
      title.push(...xmp.title);
      software.push(...xmp.software);
      dates.push(...xmp.dates);
      other.push(...xmp.other);
      const told = Object.values(xmp).some((list) => list.length > 0);
      if (!told) other.push(XMP_DETAILS);
    }
    software.push(...pieceNames(root).map(pieceWords));
  }

  let comments = 0;
  let pageAttachments = 0;
  let pageDetails = false;
  const count = fact(() => pdf.countPages(), 0);
  for (let index = 0; index < count; index++) {
    if (index % PAGES_BETWEEN_BREATHS === PAGES_BETWEEN_BREATHS - 1) {
      await breathe();
    }
    if (signal?.aborted) throw new WorkFailure(CANCELLED);
    const page = fact(() => pdf.findPage(index), null);
    if (!page) continue;
    const annots = annotationsOf(page);
    comments += annots.comments;
    pageAttachments += annots.attachments;
    if (author.length < MAX_VALUES * 2) author.push(...annots.authors);
    if (software.length < MAX_VALUES * 2) {
      software.push(...pieceNames(page).map(pieceWords));
    }
    if (!pageDetails) {
      pageDetails = fact(() => page.get('Metadata').isStream(), false);
    }
  }
  if (pageDetails) other.push(PAGE_DETAILS);

  const embedded = fact(() => Object.keys(pdf.getEmbeddedFiles()), []);
  const associated = root
    ? fact(() => {
        const list = root.get('AF');
        return list.isArray() ? list.length : 0;
      }, 0)
    : 0;
  const attachmentNames = valuesTold(embedded).slice(0, MAX_NAMES);
  const attachments = embedded.length + associated + pageAttachments;

  return {
    author: valuesTold(author),
    title: valuesTold(title),
    software: valuesTold(software),
    dates: [...new Set(dates)].slice(0, MAX_VALUES),
    other: valuesTold(other),
    attachments,
    attachmentNames: attachmentNames.slice(0, attachments),
    comments,
    versions: Math.max(0, fact(() => pdf.countVersions(), 1) - 1),
  };
}

export const answerMetadata: AskWork<'metadata'> = async (ask, { signal }) => {
  const document = await heldDocument(ask.doc);
  const pdf = document.asPDF();
  if (!pdf) throw new WorkFailure(UNREADABLE);
  return foundIn(pdf, signal);
};

// Removing.

/** Where a kept detail found only in XMP goes in the plain details, and
 *  how its value is written there. */
const XMP_TO_INFO: readonly {
  kind: ChosenKind;
  property: string;
  key: string;
  date?: true;
}[] = [
  { kind: 'author', property: 'dc:creator', key: 'Author' },
  { kind: 'title', property: 'dc:title', key: 'Title' },
  { kind: 'title', property: 'dc:description', key: 'Subject' },
  { kind: 'title', property: 'pdf:Keywords', key: 'Keywords' },
  { kind: 'software', property: 'xmp:CreatorTool', key: 'Creator' },
  { kind: 'software', property: 'pdf:Producer', key: 'Producer' },
  {
    kind: 'dates',
    property: 'xmp:CreateDate',
    key: 'CreationDate',
    date: true,
  },
  { kind: 'dates', property: 'xmp:ModifyDate', key: 'ModDate', date: true },
];

/** Keeps in the plain details what is kept of the XMP packet about to go:
 *  each kept detail the plain ones don't have already. */
function keepFromXmp(pdf: PdfDocument, xml: string, choice: MetadataChoice) {
  for (const { kind, property, key, date } of XMP_TO_INFO) {
    if (choice[kind] || infoValue(pdf, key)) continue;
    const values = xmpValues(xml, property);
    if (values.length === 0) continue;
    const value = date
      ? toPdfDate(xmpDate(values[0]) ?? '')
      : // A list of authors or keywords is kept as one line, as the
        // plain details hold one.
        values.join(property === 'dc:creator' ? '; ' : ', ');
    if (value) pdf.setMetaData(`info:${key}`, value);
  }
}

/** Takes the chosen kinds out of the document's plain details, and the
 *  details out of the file altogether if none are left. */
function removeInfo(pdf: PdfDocument, choice: MetadataChoice) {
  const info = infoOf(pdf);
  if (!info) return;
  for (const kind of DETAIL_KINDS) {
    if (!choice[kind]) continue;
    const keys = kind === 'other' ? ownKeys(info) : INFO_KEYS[kind];
    for (const key of keys) info.delete(key);
  }
  let left = 0;
  info.forEach(() => left++);
  if (left === 0) pdf.getTrailer().delete('Info');
}

/**
 * Takes chosen comments and attachments off each page, and, from those
 * kept, the names of who made them and when, if those are chosen. A pop-up
 * whose comment goes, goes with it.
 */
function removeFromPages(
  pdf: PdfDocument,
  choice: MetadataChoice,
  signal: AbortSignal,
) {
  const count = pdf.countPages();
  for (let index = 0; index < count; index++) {
    if (index % PAGES_BETWEEN_BREATHS === 0) stopIfCancelled(signal);
    const page = pdf.findPage(index);
    if (choice.software) page.delete('PieceInfo');
    if (dropsXmp(choice)) page.delete('Metadata');
    const annots = page.get('Annots');
    if (!annots.isArray()) continue;
    const gone = new Set<number>();
    const kept: PdfObject[] = [];
    const length = annots.length;
    for (let at = 0; at < length; at++) {
      const annot = annots.get(at);
      const type = nameOf(fact(() => annot.get('Subtype'), annot));
      const goes =
        (choice.comments && COMMENT_TYPES.includes(type)) ||
        (choice.attachments && ATTACHMENT_TYPES.includes(type));
      if (goes) {
        if (annot.isIndirect()) gone.add(annot.asIndirect());
        continue;
      }
      kept.push(annot);
    }
    const left = pdf.newArray();
    for (const annot of kept) {
      // A pop-up shows its comment's text: with that comment gone, it
      // would show it still.
      const parent = fact(() => annot.get('Parent'), null);
      if (
        parent &&
        fact(() => parent.isIndirect(), false) &&
        gone.has(parent.asIndirect())
      ) {
        continue;
      }
      if (!annot.isDictionary()) continue;
      const type = nameOf(fact(() => annot.get('Subtype'), annot));
      if (!NOT_COMMENTS.includes(type)) {
        if (choice.author) annot.delete('T');
        if (choice.dates) {
          annot.delete('M');
          annot.delete('CreationDate');
        }
      }
      left.push(annot);
    }
    if (left.length === 0) page.delete('Annots');
    else page.put('Annots', left);
  }
}

/** Takes what was chosen out of every object in the file: XMP packets,
 *  private data, and files associated with a part of it. */
function removeEverywhere(
  pdf: PdfDocument,
  choice: MetadataChoice,
  signal: AbortSignal,
) {
  const keys = [
    ...(dropsXmp(choice) ? ['Metadata'] : []),
    ...(choice.software ? ['PieceInfo'] : []),
    ...(choice.attachments ? ['AF'] : []),
  ];
  if (keys.length === 0) return;
  const count = pdf.countObjects();
  for (let number = 1; number < count; number++) {
    if (number % OBJECTS_BETWEEN_CHECKS === 0) stopIfCancelled(signal);
    const object = pdf.newIndirect(number);
    if (!fact(() => object.isDictionary(), false)) continue;
    for (const key of keys) {
      fact(() => object.delete(key), undefined);
    }
  }
}

/** Removes from `pdf` what `choice` says, in place. */
export function removeMetadata(
  pdf: PdfDocument,
  choice: MetadataChoice,
  signal: AbortSignal,
) {
  const root = pdf.getTrailer().get('Root');
  if (dropsXmp(choice)) {
    const xml = xmpOf(root);
    if (xml) keepFromXmp(pdf, xml, choice);
  }
  removeInfo(pdf, choice);
  if (choice.attachments) {
    const names = root.get('Names');
    if (names.isDictionary()) {
      names.delete('EmbeddedFiles');
      let left = 0;
      names.forEach(() => left++);
      if (left === 0) root.delete('Names');
    }
    root.delete('Collection');
  }
  removeFromPages(pdf, choice, signal);
  removeEverywhere(pdf, choice, signal);
}

/** Whether any object in the file still has one of `keys`. */
function anyLeft(pdf: PdfDocument, keys: readonly string[]): boolean {
  if (keys.length === 0) return false;
  const count = pdf.countObjects();
  for (let number = 1; number < count; number++) {
    const object = pdf.newIndirect(number);
    if (!fact(() => object.isDictionary(), false)) continue;
    for (const key of keys) {
      if (!fact(() => object.get(key).isNull(), true)) return true;
    }
  }
  return false;
}

/** What a cleaned copy must be. */
export interface CleanExpected {
  sizes: readonly Size[];
  password: string;
  choice: MetadataChoice;
  /** What the PDF it was made from held. */
  before: MetadataFound;
  /** The plain details kept, by key, as they were. */
  kept: Record<string, string>;
}

/** The plain details `choice` keeps that `pdf` has, by key. */
function keptDetails(
  pdf: PdfDocument,
  choice: MetadataChoice,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const kind of ['author', 'title', 'software', 'dates'] as const) {
    if (choice[kind]) continue;
    for (const key of INFO_KEYS[kind]) {
      const value = infoValue(pdf, key);
      if (value) kept[key] = value;
    }
  }
  return kept;
}

/**
 * Opens `file` afresh and throws, with words for the person, unless what
 * was chosen is gone from it, what was kept is still there, it keeps no
 * earlier version, and it has the pages it should.
 */
export async function verifyClean(
  file: string,
  expected: CleanExpected,
): Promise<void> {
  await verifySaved(file, {
    sizes: expected.sizes,
    password: expected.password,
  });
  let document;
  try {
    document = await openPdf(await readFile(file));
  } catch (error) {
    if (isOutOfMemory(error)) throw error;
    throw new WorkFailure(NOT_SAVED);
  }
  try {
    if (document.needsPassword()) {
      document.authenticatePassword(expected.password);
    }
    const pdf = document.asPDF();
    if (!pdf) throw new WorkFailure(NOT_SAVED);
    const { choice, before } = expected;
    const after = await foundIn(pdf);
    if (after.versions > 0) throw new WorkFailure(NOT_ALL_GONE);
    for (const kind of Object.keys(choice) as ChosenKind[]) {
      if (choice[kind] && holds(after, kind)) {
        throw new WorkFailure(NOT_ALL_GONE);
      }
    }
    for (const [key, value] of Object.entries(expected.kept)) {
      if (infoValue(pdf, key) !== value) throw new WorkFailure(NOT_SAVED);
    }
    if (!choice.comments && after.comments !== before.comments) {
      throw new WorkFailure(NOT_SAVED);
    }
    const keys = [
      ...(dropsXmp(choice) ? ['Metadata'] : []),
      ...(choice.software ? ['PieceInfo'] : []),
      ...(choice.attachments ? ['AF', 'EmbeddedFiles'] : []),
    ];
    if (anyLeft(pdf, keys)) throw new WorkFailure(NOT_ALL_GONE);
  } catch (error) {
    if (error instanceof WorkFailure || isOutOfMemory(error)) throw error;
    throw new WorkFailure(NOT_SAVED);
  } finally {
    document.destroy();
  }
}

export const runRemoveMetadata: JobWork<'remove-metadata'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  const password = secrets.open?.[0] ?? '';
  const { choice } = job;
  try {
    stopIfCancelled(signal);
    const pdf = await openWhole(job.input, password);
    const file = path.join(dir, RESULT);
    try {
      const before = await foundIn(pdf, signal);
      if (!hasToRemove(before, choice)) {
        throw new WorkFailure(NOTHING_TO_REMOVE);
      }
      const sizes = pageSizes(pdf, signal);
      const kept = keptDetails(pdf, choice);
      progress(20);
      removeMetadata(pdf, choice, signal);
      progress(60);
      const expected: CleanExpected = {
        sizes,
        password,
        choice,
        before,
        kept,
      };
      await writeChecked(
        pdf,
        file,
        (written) => verifyClean(written, expected),
        signal,
      );
    } finally {
      pdf.destroy();
    }
    progress(100);
    return { files: [file], note: CHECKED_GONE };
  } catch (error) {
    throw tooBigInstead(error);
  }
};
