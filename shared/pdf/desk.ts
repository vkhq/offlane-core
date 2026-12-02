// What the Desk, the frame every PDF tool's screen sits in, decides: how
// each file it was given stands, what is said about it, what the bar says,
// whether the main button can be pressed and what it says when it can't,
// and whether the panel sits beside the work or is drawn out over it.
//
// Pure: no Electron, Node, React or engine imports, so the page and the
// unit tests load it. Nothing here holds a path or a password: a document
// is named by the id main gave it, and a locked one only says whether the
// last password tried was wrong.

import type { PdfId, PdfInfo, PdfOnDisk, PdfOpened } from './types';

/** Why a file couldn't be opened, as main says it. */
export type FailedReason = Extract<PdfOpened, { state: 'failed' }>['reason'];

/** One file the Desk was given, as it stands. `key` is the Desk's own,
 *  and lasts while the file is in the list, through reloads. */
export type DeskDoc =
  | { key: string; name: string; state: 'opening' }
  | {
      key: string;
      name: string;
      state: 'locked';
      id: PdfId;
      /** The last password tried didn't open it. */
      wrong: boolean;
      /** A password is being tried now. */
      trying: boolean;
    }
  | {
      key: string;
      name: string;
      state: 'ready';
      info: PdfInfo;
      /** Whether its file is as it was opened, as last looked at. */
      disk: PdfOnDisk;
      /** Being opened again from its file. */
      reloading: boolean;
    }
  | { key: string; name: string; state: 'failed'; reason: FailedReason };

export type ReadyDoc = Extract<DeskDoc, { state: 'ready' }>;

/** What a file is while it opens: only its name is known. */
export const openingDoc = (key: string, name: string): DeskDoc => ({
  key,
  name,
  state: 'opening',
});

/**
 * How a file stands once main has answered for it. A locked file that is
 * still locked after a password was tried was given the wrong one.
 */
export function docFrom(
  key: string,
  opened: PdfOpened,
  tried = false,
): DeskDoc {
  switch (opened.state) {
    case 'ready':
      return {
        key,
        name: opened.info.name,
        state: 'ready',
        info: opened.info,
        disk: 'same',
        reloading: false,
      };
    case 'locked':
      return {
        key,
        name: opened.name,
        state: 'locked',
        id: opened.id,
        wrong: tried,
        trying: false,
      };
    case 'failed':
      return { key, name: opened.name, state: 'failed', reason: opened.reason };
  }
}

/** The id main knows a file by, once it has one. */
export const idOf = (doc: DeskDoc): PdfId | null =>
  doc.state === 'ready' ? doc.info.id : doc.state === 'locked' ? doc.id : null;

/** The files that are open and can be worked on. */
export const readyDocs = (docs: readonly DeskDoc[]): ReadyDoc[] =>
  docs.filter((doc): doc is ReadyDoc => doc.state === 'ready');

/** The open PDFs by id, as the Board wants them. */
export function infosOf(docs: readonly DeskDoc[]): Map<PdfId, PdfInfo> {
  return new Map(readyDocs(docs).map((doc) => [doc.info.id, doc.info]));
}

/** `count` and its noun, made plural when it isn't one: "12 Pages",
 *  "1 Page". The noun is given in the singular, in the case wanted. */
export function counted(count: number, noun: string) {
  const plural = /(?:s|sh|ch|x)$/i.test(noun) ? `${noun}es` : `${noun}s`;
  return `${count.toLocaleString('en-GB')} ${count === 1 ? noun : plural}`;
}

/**
 * The facts the bar gives after the file's name: "12 pages · 3.4 MB", or
 * for several files "3 PDFs · 28 pages · 9.1 MB". Only files that are open
 * count; with none, nothing is said. `size` writes a number of bytes.
 * Pictures, each a page, are only counted: "3 pictures · 9.1 MB".
 */
export function factsLine(
  docs: readonly DeskDoc[],
  size: (bytes: number) => string,
  kind: 'pdf' | 'image' = 'pdf',
): string {
  const open = readyDocs(docs);
  if (open.length === 0) return '';
  const bytes = open.reduce((sum, doc) => sum + doc.info.bytes, 0);
  if (kind === 'image') {
    return docs.length > 1
      ? `${counted(docs.length, 'picture')} · ${size(bytes)}`
      : size(bytes);
  }
  const pages = open.reduce((sum, doc) => sum + doc.info.pages.length, 0);
  const parts = [counted(pages, 'page'), size(bytes)];
  if (docs.length > 1) parts.unshift(counted(docs.length, 'PDF'));
  return parts.join(' · ');
}

/** What the bar calls the work: the file's name, or for several the
 *  first's and how many others. */
export function deskTitle(docs: readonly DeskDoc[]): string {
  if (docs.length === 0) return '';
  if (docs.length === 1) return docs[0].name;
  return `${docs[0].name} and ${counted(docs.length - 1, 'other')}`;
}

/** Why a file couldn't be opened, in one line, as the Desk says it. */
export function failedWords(name: string, reason: FailedReason): string {
  switch (reason) {
    case 'not-pdf':
      return `${name} isn’t a PDF, or isn’t one Offlane can read.`;
    case 'damaged':
      return `${name} is too damaged to open.`;
    case 'too-big':
      return `${name} is too big to open here: over 1.5 GB or 20,000 pages.`;
    case 'gone':
      return `${name} was moved or deleted.`;
    case 'busy':
      return `Offlane couldn’t open ${name} just now. Try again.`;
  }
}

/** Said under a password that didn't open its file. */
export const WRONG_PASSWORD = 'That password didn’t open it.';

/** A thing the Desk says above the work about one file, with the button
 *  that deals with it, if there is one. */
export interface DeskNotice {
  /** Lasting, so a dismissed one stays dismissed: the file's key and the
   *  kind of notice. */
  id: string;
  key: string;
  kind: 'repaired' | 'xfa' | 'changed' | 'gone';
  words: string;
  /** The button's title, and what it does. */
  action?: { title: string; does: 'reload' | 'choose' };
  /** Can be put away with ✕. */
  dismissible: boolean;
}

/** Said of a file Offlane had to mend to open. */
export const REPAIRED =
  'Some parts were damaged. Offlane repaired what it could.';
/** Said of a form only the app it was made with can fill in. */
export const XFA = 'This form needs its own app to be filled in.';

/**
 * What is said above the work, file by file: that it changed on disk or
 * went, which come first as they matter most, then that it was repaired or
 * holds a form of its own kind. Those in `dismissed`, by id, aren't said.
 */
export function deskNotices(
  docs: readonly DeskDoc[],
  dismissed: ReadonlySet<string> = new Set(),
): DeskNotice[] {
  const urgent: DeskNotice[] = [];
  const quiet: DeskNotice[] = [];
  for (const doc of readyDocs(docs)) {
    const { key, name, info } = doc;
    if (doc.disk === 'changed')
      urgent.push({
        id: `${key}:changed:${info.version}`,
        key,
        kind: 'changed',
        words: `${name} changed since it was opened.`,
        action: { title: 'Reload', does: 'reload' },
        dismissible: false,
      });
    else if (doc.disk === 'gone')
      urgent.push({
        id: `${key}:gone:${info.version}`,
        key,
        kind: 'gone',
        words: `${name} was moved or deleted.`,
        action: { title: 'Choose Again', does: 'choose' },
        dismissible: false,
      });
    if (info.repaired)
      quiet.push({
        id: `${key}:repaired:${info.version}`,
        key,
        kind: 'repaired',
        words: docs.length > 1 ? `${name}: ${REPAIRED}` : REPAIRED,
        dismissible: true,
      });
    if (info.xfa)
      quiet.push({
        id: `${key}:xfa:${info.version}`,
        key,
        kind: 'xfa',
        words: docs.length > 1 ? `${name}: ${XFA}` : XFA,
        dismissible: true,
      });
  }
  return [...urgent, ...quiet].filter((notice) => !dismissed.has(notice.id));
}

/** The most one save may make, in bytes; past it, the person is asked to
 *  split the work first. */
export const MAX_SAVE_BYTES = 300 * 1024 * 1024;

/** Said when a save would make a file over MAX_SAVE_BYTES. */
export const TOO_BIG_TO_SAVE =
  'This would make a file over 300 MB, more than Offlane can save in one go. Split it first.';

/** Whether a save of about `bytes` would be too big to make. */
export const tooBigToSave = (bytes: number) =>
  Number.isFinite(bytes) && bytes > MAX_SAVE_BYTES;

/** Said before the first save of a PDF that holds a certificate
 *  signature. */
export const SIGNED =
  'This PDF is signed. Saving a copy with changes makes that signature invalid.';

/**
 * The signed files a save must warn about first: those that hold a
 * certificate signature and haven't been warned of, by key, since they
 * were opened.
 */
export function signedToWarn(
  docs: readonly DeskDoc[],
  warned: ReadonlySet<string>,
): ReadyDoc[] {
  return readyDocs(docs).filter(
    (doc) => doc.info.signed && !warned.has(doc.key),
  );
}

/**
 * Whether the main button can be pressed, and if not, why, in words to
 * show beside it. The Desk's own reasons come first: no file, one still
 * opening or locked, a file that changed or went, a save too big. Then the
 * tool's (`toolReason`), such as nothing being chosen.
 */
export function mainReason({
  docs,
  toolReason = '',
  saveBytes,
  running = false,
  takesLocked = false,
}: {
  docs: readonly DeskDoc[];
  /** Why the tool can't save now, or '' when it can. */
  toolReason?: string;
  /** About how big the save would be, if the tool knows. */
  saveBytes?: number;
  /** A run the button started is still under way. */
  running?: boolean;
  /** The tool unlocks locked files itself, as its button is pressed. */
  takesLocked?: boolean;
}): string {
  if (docs.length === 0) return 'Add a PDF first.';
  if (running) return '';
  for (const doc of docs) {
    switch (doc.state) {
      case 'opening':
        return `${doc.name} is still opening.`;
      case 'locked':
        if (takesLocked) break;
        return `Unlock ${doc.name} first.`;
      case 'failed':
        return `${doc.name} couldn’t be opened. Remove it or choose another.`;
      case 'ready':
        if (doc.reloading) return `${doc.name} is opening again.`;
        if (doc.disk === 'changed') return `Reload ${doc.name} first.`;
        if (doc.disk === 'gone') return `${doc.name} was moved or deleted.`;
    }
  }
  if (saveBytes !== undefined && tooBigToSave(saveBytes))
    return 'The file would be over 300 MB.';
  return toolReason;
}

/** The line under the main button: that the files given aren't changed. */
export function unchangedLine(
  docs: readonly DeskDoc[],
  kind: 'pdf' | 'image' = 'pdf',
): string {
  if (docs.length === 0) return '';
  if (docs.length === 1) return `${docs[0].name} isn’t changed.`;
  if (docs.length === 2)
    return `${docs[0].name} and ${docs[1].name} aren’t changed.`;
  return `The ${docs.length} ${kind === 'image' ? 'pictures' : 'PDFs'} aren’t changed.`;
}

/** Below this window width the panel becomes a drawer drawn out from the
 *  bar, and the main button moves to the foot of the work. */
export const DRAWER_BELOW = 1080;

/** Where the panel goes in a window `width` wide. */
export const panelMode = (width: number): 'side' | 'drawer' =>
  width < DRAWER_BELOW ? 'drawer' : 'side';

/**
 * Whether a file opened again can keep the work done on it: only if it has
 * as many pages as before, so every page the work names is still there.
 */
export const keepsWork = (before: PdfInfo, after: PdfInfo) =>
  before.pages.length === after.pages.length;

/**
 * The files' list with `doc` in the place of the one with its key; the same
 * list when it isn't there, as after it was closed while it opened.
 */
export function replaceDoc(
  docs: readonly DeskDoc[],
  doc: DeskDoc,
): readonly DeskDoc[] {
  const at = docs.findIndex((each) => each.key === doc.key);
  if (at < 0) return docs;
  const next = [...docs];
  next[at] = doc;
  return next;
}
