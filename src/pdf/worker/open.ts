// Opens a PDF in the reader and says what it holds: each page's size as it
// is seen, its turn and label, and the facts a screen needs before it shows
// anything (forms, signatures, attachments, limits, a password).
//
// The file is read through a stream over a file descriptor, so the engine
// takes only the parts it needs and a large file never has to fit in its
// memory. The descriptor is opened without following a link, and what it
// is (a device, its inode, size and time) is kept: the reader closes all
// but the eight documents used last, and one opened again later must still
// be the same file, or the pages a screen was told about would be wrong.
//
// Everything said about a failure is one of a few fixed reasons, never the
// engine's own words, which can quote the file or name its path.
//
// No Electron import.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';

import {
  MAX_PDF_BYTES,
  MAX_PDF_PAGES,
  type PageInfo,
  type PdfId,
  type PdfOpened,
  type Turn,
} from '../../../shared/pdf/types';
import { CANCELLED } from '../messages';
import { type AskWork, WorkFailure } from './context';
import {
  type EngineDocument,
  type StreamSource,
  openPdfStream,
} from './engine';

/** How many documents the engine holds open at once. */
export const MAX_OPEN_DOCUMENTS = 8;
/** How many documents the reader remembers how to open again. Past this,
 *  those closed and used least lately are forgotten. */
const MAX_KNOWN_DOCUMENTS = 1_000;
/** The longest label told for a page. */
const MAX_LABEL = 100;
/** The size given to a page the engine can't measure: US Letter. */
const FALLBACK_SIZE = [612, 792] as const;
/** The largest side a page may be told to have, in points. */
const MAX_SIDE = 14_400 * 75_000;

type FailedReason = Extract<PdfOpened, { state: 'failed' }>['reason'];

/** Said when a document is asked about after the file it came from
 *  changed or went. */
export const CHANGED = 'This PDF changed since it was opened. Open it again.';
/** Said when a document is asked about that isn't open. */
export const NOT_OPEN = 'This PDF isn’t open any more. Open it again.';
/** Said when a locked document is asked about before it is unlocked. */
export const STILL_LOCKED = 'This PDF needs its password first.';

/** What a file was when it was first opened. */
interface Identity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/** A document the reader has been told of. */
interface Held {
  path: string;
  identity: Identity;
  /** Open in the engine, or null if it was closed to make room. */
  document: EngineDocument | null;
  /** Needs a password that hasn't been given yet. */
  locked: boolean;
  /** The password that opened it, kept only in this process's memory,
   *  only for opening it again after it was closed to make room. */
  password: string | null;
}

/** The documents told of, the one used last at the end. */
const held = new Map<PdfId, Held>();

/** Why a file can't be opened, as one of the fixed reasons. */
class OpenProblem extends Error {
  constructor(readonly reason: FailedReason) {
    super(reason);
  }
}

/** The reason for an engine's or the system's error. */
function reasonOf(error: unknown): FailedReason {
  if (error instanceof OpenProblem) return error.reason;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP')
    return 'gone';
  if (code === 'EACCES' || code === 'EPERM') return 'gone';
  if (code === 'EISDIR') return 'not-pdf';
  if (error instanceof RangeError) return 'too-big';
  const words = error instanceof Error ? error.message : String(error);
  if (/out of memory|\bOOM\b|malloc|alloc/i.test(words)) return 'too-big';
  return 'damaged';
}

const sameFile = (a: Identity, b: Identity) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs;

/** Whether the first kilobyte says it is a PDF, as the format allows the
 *  mark to be anywhere in it. */
function markedPdf(fd: number, size: number): boolean {
  const start = Buffer.alloc(Math.min(1024, size));
  const got = readSync(fd, start, 0, start.length, 0);
  return start.subarray(0, got).includes('%PDF-');
}

/**
 * Opens the file at `file` in the engine, through its descriptor. If
 * `expected` is given, the file must still be the one it describes.
 * Throws an `OpenProblem`, or a `WorkFailure` saying it changed.
 */
async function openFile(
  file: string,
  expected: Identity | null,
): Promise<{ document: EngineDocument; identity: Identity }> {
  let fd: number;
  try {
    // Never through a link: main gives the real path, so a link found
    // there now is something put in the file's place.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (expected) throw new WorkFailure(CHANGED);
    throw new OpenProblem(reasonOf(error));
  }
  let owned = true;
  const closeOnce = () => {
    if (!owned) return;
    owned = false;
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
  };
  try {
    const stats = fstatSync(fd);
    const identity: Identity = {
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    };
    if (expected && !sameFile(expected, identity))
      throw new WorkFailure(CHANGED);
    if (!stats.isFile() || stats.size === 0) throw new OpenProblem('not-pdf');
    if (stats.size > MAX_PDF_BYTES) throw new OpenProblem('too-big');
    if (!markedPdf(fd, stats.size)) throw new OpenProblem('not-pdf');
    const { size } = stats;
    const source: StreamSource = {
      fileSize: () => size,
      read: (memory, offset, length, position) => {
        if (!owned || position >= size) return 0;
        return readSync(fd, memory, offset, length, position);
      },
      close: closeOnce,
    };
    // From here the engine closes the descriptor, through `source`.
    const document = await openPdfStream(source);
    return { document, identity };
  } catch (error) {
    closeOnce();
    if (error instanceof WorkFailure || error instanceof OpenProblem)
      throw error;
    throw new OpenProblem(reasonOf(error));
  }
}

/** Puts `doc` last, as the one used most lately, and closes the documents
 *  used least lately past the limit. */
function touch(doc: PdfId, entry: Held) {
  held.delete(doc);
  held.set(doc, entry);
  let open = 0;
  for (const one of held.values()) if (one.document) open += 1;
  for (const [id, one] of held) {
    if (open <= MAX_OPEN_DOCUMENTS) break;
    if (id === doc || !one.document) continue;
    one.document.destroy();
    one.document = null;
    open -= 1;
  }
  for (const [id, one] of held) {
    if (held.size <= MAX_KNOWN_DOCUMENTS) break;
    if (id !== doc && !one.document) held.delete(id);
  }
}

/** Forgets a document, closing it if it is open. */
export function forget(doc: PdfId) {
  const entry = held.get(doc);
  if (!entry) return;
  held.delete(doc);
  entry.document?.destroy();
  entry.document = null;
  entry.password = null;
}

/** What the reader was told of the document `doc`, or null if it isn't
 *  known: where its file is, how big, and whether it needed a password. */
export function heldFacts(
  doc: PdfId,
): { path: string; bytes: number; neededPassword: boolean } | null {
  const entry = held.get(doc);
  if (!entry) return null;
  return {
    path: entry.path,
    bytes: entry.identity.size,
    neededPassword: entry.locked || entry.password !== null,
  };
}

/** How many documents are open in the engine, and how many are known. */
export function heldCounts(): { open: number; known: number } {
  let open = 0;
  for (const one of held.values()) if (one.document) open += 1;
  return { open, known: held.size };
}

/**
 * The open document `doc`, opened again from its file if it was closed to
 * make room. Fails, in words for the person, if it isn't known, is still
 * locked, or its file is no longer the one first opened.
 */
export async function heldDocument(doc: PdfId): Promise<EngineDocument> {
  const entry = held.get(doc);
  if (!entry) throw new WorkFailure(NOT_OPEN);
  if (entry.locked) throw new WorkFailure(STILL_LOCKED);
  if (!entry.document) {
    let opened;
    try {
      opened = await openFile(entry.path, entry.identity);
    } catch (error) {
      if (error instanceof WorkFailure) throw error;
      throw new WorkFailure(CHANGED);
    }
    const { document } = opened;
    if (
      document.needsPassword() &&
      !(entry.password && document.authenticatePassword(entry.password) > 0)
    ) {
      document.destroy();
      throw new WorkFailure(STILL_LOCKED);
    }
    // Forgotten while it was opening: nothing may keep it.
    if (held.get(doc) !== entry) {
      document.destroy();
      throw new WorkFailure(NOT_OPEN);
    }
    entry.document = document;
  }
  touch(doc, entry);
  return entry.document;
}

/**
 * Tries `password` on the locked document `doc`. If it works the document
 * is unlocked and the password kept beside it, in this process only, to
 * open it again after it is closed to make room. Whether it worked.
 */
export async function unlockHeld(
  doc: PdfId,
  password: string,
): Promise<boolean> {
  const entry = held.get(doc);
  if (!entry) throw new WorkFailure(NOT_OPEN);
  if (!entry.locked) return true;
  if (!entry.document) {
    try {
      entry.document = (await openFile(entry.path, entry.identity)).document;
    } catch (error) {
      if (error instanceof WorkFailure) throw error;
      throw new WorkFailure(CHANGED);
    }
  }
  touch(doc, entry);
  if (entry.document.authenticatePassword(password) <= 0) return false;
  entry.locked = false;
  entry.password = password;
  return true;
}

/** A turn from a page's `/Rotate`, which may be any multiple of 90. */
export const turnOf = (rotate: number): Turn =>
  ((((Math.round(rotate / 90) * 90) % 360) + 360) % 360) as Turn;

/** A fact about a document, or `fallback` if reading it fails: a damaged
 *  part never stops the rest being told. */
function fact<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** Lets messages through now and then in a long piece of work, so one to
 *  stop it is heard. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

type PdfDocumentOf = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocumentOf['getTrailer']>;

/** The most fields looked at for a signature, and how deep. */
const MAX_FIELDS_SEEN = 10_000;
const MAX_FIELD_DEPTH = 32;

/** How many form fields there are, and whether any holds a signature. A
 *  field may be split into kids, which take its kind; a loop in a hostile
 *  file ends at the limits. */
function formFacts(fields: PdfObject): { count: number; signed: boolean } {
  let count = 0;
  let signed = false;
  const visit = (list: PdfObject, kind: string | null, depth: number) => {
    if (!list.isArray() || depth > MAX_FIELD_DEPTH) return;
    for (let i = 0; i < list.length && count < MAX_FIELDS_SEEN; i++) {
      const field = list.get(i);
      if (!field.isDictionary()) continue;
      count += 1;
      const own = field.get('FT');
      const fieldKind = own.isName() ? own.asName() : kind;
      if (fieldKind === 'Sig' && field.get('V').isDictionary()) signed = true;
      visit(field.get('Kids'), fieldKind, depth + 1);
    }
  };
  visit(fields, null, 0);
  return { count, signed };
}

/**
 * What a page is told about the open document `document`: locked if it
 * still needs a password, else every page as it is seen and the facts in
 * `PdfInfo`. `neededPassword` says a password was needed, and has opened it.
 */
export async function describe(
  document: EngineDocument,
  doc: PdfId,
  name: string,
  bytes: number,
  options: {
    signal?: AbortSignal;
    neededPassword?: boolean;
    /** The most pages it may have; tests pass fewer. */
    maxPages?: number;
  } = {},
): Promise<PdfOpened> {
  // The engine still says a password is needed once one has opened it, so
  // a document a password opened is taken as it is.
  if (!options.neededPassword && document.needsPassword()) {
    return { state: 'locked', id: doc, name };
  }
  const count = fact(() => document.countPages(), 0);
  if (count < 1) return { state: 'failed', name, reason: 'damaged' };
  if (count > (options.maxPages ?? MAX_PDF_PAGES))
    return { state: 'failed', name, reason: 'too-big' };

  const pdf = document.asPDF();
  let repaired = fact(() => pdf?.wasRepaired() ?? false, true);
  let measured = 0;
  const pages: PageInfo[] = [];
  for (let i = 0; i < count; i++) {
    if (i % 1_000 === 999) {
      await breathe();
      if (options.signal?.aborted) throw new WorkFailure(CANCELLED);
    }
    let page;
    try {
      page = document.loadPage(i);
    } catch {
      // A page that can't be loaded still has a place; it is drawn as
      // missing later. The document is said to have been repaired.
      repaired = true;
      pages.push({
        width: FALLBACK_SIZE[0],
        height: FALLBACK_SIZE[1],
        turn: 0,
        label: String(i + 1),
      });
      continue;
    }
    try {
      // The bounds are the crop box, turned and scaled by the page's own
      // unit: the page as it is seen.
      const [x0, y0, x1, y1] = fact(() => page.getBounds(), [0, 0, 0, 0]);
      const width = x1 - x0;
      const height = y1 - y0;
      const fits = (side: number) =>
        Number.isFinite(side) && side > 0 && side <= MAX_SIDE;
      const sized = fits(width) && fits(height);
      if (sized) measured += 1;
      else repaired = true;
      const rotate = fact(() => {
        if (!('getObject' in page)) return 0;
        const value = page.getObject().getInheritable('Rotate');
        return value.isNumber() ? value.asNumber() : 0;
      }, 0);
      pages.push({
        width: sized ? width : FALLBACK_SIZE[0],
        height: sized ? height : FALLBACK_SIZE[1],
        turn: Number.isFinite(rotate) ? turnOf(rotate) : 0,
        label:
          fact(() => page.getLabel(), '').slice(0, MAX_LABEL) || String(i + 1),
      });
    } finally {
      page.destroy();
    }
  }
  // A file that claims pages it doesn't have is damaged, not a long run
  // of blank ones.
  if (measured === 0) return { state: 'failed', name, reason: 'damaged' };

  // Read by path from the trailer: a missing key gives the engine's null
  // object, which reads as nothing all the way down.
  const trailer = fact(() => pdf?.getTrailer() ?? null, null);
  const form = fact(
    () =>
      trailer
        ? formFacts(trailer.get('Root', 'AcroForm', 'Fields'))
        : { count: 0, signed: false },
    { count: 0, signed: false },
  );
  const has = (...keys: string[]) =>
    fact(() => (trailer ? !trailer.get(...keys).isNull() : false), false);
  const allowed = (permission: 'print' | 'copy' | 'edit') =>
    fact(() => document.hasPermission(permission), true);

  return {
    state: 'ready',
    info: {
      id: doc,
      name,
      bytes,
      version: 1,
      pages,
      outline: has('Root', 'Outlines', 'First'),
      forms: form.count > 0,
      signed: form.signed,
      xfa: has('Root', 'AcroForm', 'XFA'),
      attachments: fact(
        () => (pdf ? Object.keys(pdf.getEmbeddedFiles()).length : 0),
        0,
      ),
      repaired,
      limits: {
        print: !allowed('print'),
        copy: !allowed('copy'),
        edit: !allowed('edit'),
      },
      encrypted: options.neededPassword
        ? 'password'
        : has('Encrypt')
          ? 'limits'
          : 'no',
    },
  };
}

export const answerOpen: AskWork<'open'> = async (ask, { signal }) => {
  // Asked again for the same id, as after the file changed: from new.
  forget(ask.doc);
  const name = path.basename(ask.path);
  let opened;
  try {
    opened = await openFile(ask.path, null);
  } catch (error) {
    return { state: 'failed', name, reason: reasonOf(error) };
  }
  const { document, identity } = opened;
  let told: PdfOpened;
  try {
    told = await describe(document, ask.doc, name, identity.size, { signal });
  } catch (error) {
    document.destroy();
    if (error instanceof WorkFailure) throw error;
    return { state: 'failed', name, reason: reasonOf(error) };
  }
  if (told.state === 'failed') {
    document.destroy();
    return told;
  }
  // Asked again while this one was being described: the newer one wins.
  if (held.has(ask.doc)) {
    document.destroy();
    throw new WorkFailure(NOT_OPEN);
  }
  const entry: Held = {
    path: ask.path,
    identity,
    document,
    locked: told.state === 'locked',
    password: null,
  };
  touch(ask.doc, entry);
  return told;
};
