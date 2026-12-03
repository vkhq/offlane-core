// What main tells a page about an open PDF. A page names a PDF by its id and
// never gets a path or the file's bytes.
// No Electron, Node, React or engine imports, so the page and the unit tests
// load it.
import type { PresetName } from './compress';
import type { CompressCompared, CompressEstimate } from './looks';
import type { Box } from './jobs';
import type { PageLink } from './links';
import type { MetadataFound } from './metadata';
import type { OutHow, OutPage, PagesOut } from './out';
import type { FormField, Hit, OutlineItem, PageText } from './text';
import type { PageWeights } from './weights';

/** A random id for one open PDF, which belongs to one window and dies with
 *  its tab. Matches ^[A-Za-z0-9_-]{16,64}$. */
export type PdfId = string;

/** The largest file a PDF screen opens, in bytes; past it, `too-big`. */
export const MAX_PDF_BYTES = 1.5 * 1024 * 1024 * 1024;
/** The most pages a PDF may have to be opened. */
export const MAX_PDF_PAGES = 20_000;

/** A quarter turn clockwise, in degrees. */
export type Turn = 0 | 90 | 180 | 270;

/** One page as it is seen, in points. */
export interface PageInfo {
  width: number;
  height: number;
  turn: Turn;
  label: string;
}

export interface PdfInfo {
  id: PdfId;
  name: string;
  bytes: number;
  /** Goes up each time the file is reopened because it changed. */
  version: number;
  pages: PageInfo[];
  outline: boolean;
  forms: boolean;
  signed: boolean;
  xfa: boolean;
  attachments: number;
  repaired: boolean;
  limits: { print: boolean; copy: boolean; edit: boolean };
  encrypted: 'no' | 'limits' | 'password';
}

export type PdfOpened =
  | { state: 'ready'; info: PdfInfo }
  | { state: 'locked'; id: PdfId; name: string }
  | {
      state: 'failed';
      name: string;
      reason: 'not-pdf' | 'damaged' | 'too-big' | 'gone' | 'busy';
    };

/** The channels window.pdf's calls go by, page to main. */
export const PDF_IPC = {
  open: 'pdf:open',
  close: 'pdf:close',
  unlock: 'pdf:unlock',
  setSecret: 'pdf:set-secret',
  outline: 'pdf:outline',
  text: 'pdf:text',
  search: 'pdf:search',
  fields: 'pdf:fields',
  // A page's links, and opening one that goes to the web or an email.
  links: 'pdf:links',
  openLink: 'pdf:open-link',
  // What a PDF screen needs around its document: whether its file changed,
  // opening it again, and showing it in the Finder.
  onDisk: 'pdf:on-disk',
  reload: 'pdf:reload',
  reveal: 'pdf:reveal',
  // One ticket for the passwords of a run's files.
  setSecrets: 'pdf:set-secrets',
  // How making a PDF smaller would come out, before it is made.
  estimate: 'pdf:estimate',
  compare: 'pdf:compare',
  // What each page takes of its file, for the size of a part.
  weights: 'pdf:weights',
  // Pages taken out as a PDF of their own: dragged out, or copied.
  pagesOut: 'pdf:pages-out',
  // How the Mac writes dates, for a date put on a page.
  locale: 'pdf:locale',
  // What a PDF says about itself beside its pages.
  metadata: 'pdf:metadata',
  // Where a page has anything drawn, for trimming its white margins.
  ink: 'pdf:ink',
} as const;

/** Whether an open PDF's file is as it was opened, changed, or gone. */
export type PdfOnDisk = 'same' | 'changed' | 'gone';

/** What the preload gives a page as window.pdf. Every call but `close`
 *  answers through main's envelope; `close` waits for nothing. */
export interface PdfApi {
  /** Opens the file a saved-file token stands for. */
  open(token: string): Promise<PdfOpened>;
  /** Lets go of an open PDF: its id means nothing after. */
  close(id: PdfId): void;
  /** Tries a password on a locked PDF: still `locked` if it was wrong.
   *  Once it opens, main keeps the password while the PDF is open. */
  unlock(id: PdfId, password: string): Promise<PdfOpened>;
  /**
   * A ticket for a password, which a run names in place of the password
   * itself: good for one run, from this window, for a minute. With an open
   * PDF's id and an empty password, it stands for the password that PDF
   * was unlocked with; with no id, for `password`, which can't be empty.
   */
  setSecret(id: PdfId | null, password: string): Promise<string>;
  /**
   * One ticket for the passwords of the open PDFs a run works on, in the
   * run's order (a PDF given twice is named twice): each the password it
   * was unlocked with, or none. Good for one run, from this window, for a
   * minute; each of the run's jobs takes those of its own files.
   */
  setSecrets(ids: PdfId[]): Promise<string>;
  /** Its bookmarks, with the page each goes to. */
  outline(id: PdfId): Promise<OutlineItem[]>;
  /** The words on a page, from 0, with their boxes; and whether the page
   *  looks blank or scanned. */
  text(id: PdfId, page: number): Promise<PageText>;
  /** Where words are, case and accents aside, in page order; pages near
   *  `from` are searched first. A newer search of the same PDF stops this
   *  one, which then fails as "Cancelled". */
  search(id: PdfId, query: string, from?: number): Promise<Hit[]>;
  /** Its form fields, each where it is on its page. */
  fields(id: PdfId): Promise<FormField[]>;
  /** The links on a page, from 0: to its own pages, and to web and email
   *  addresses that may be opened. */
  links(id: PdfId, page: number): Promise<PageLink[]>;
  /** Opens the web or email link at `index` in the list `links` gave for
   *  that page, as main reads it from the PDF again. False when it wasn't
   *  opened, as when another was opened a moment ago. */
  openLink(id: PdfId, page: number, index: number): Promise<boolean>;
  /** Whether its file is as it was when it was opened. */
  onDisk(id: PdfId): Promise<PdfOnDisk>;
  /** Opens it again from its file, under the same id, as the next version.
   *  A file that has gone answers `failed`, and the id means nothing after. */
  reload(id: PdfId): Promise<PdfOpened>;
  /** Shows its file in the Finder. */
  reveal(id: PdfId): Promise<null>;
  /** What each preset would likely make of it, and what its bytes are
   *  spent on now. Asking again for the same version is free. */
  estimate(id: PdfId): Promise<CompressEstimate>;
  /**
   * Its page `page`, from 0, drawn `width` pixels wide (one of the widths
   * pictures come in) as it is and as `preset` would make it: two pictures'
   * URLs, good until this window's next comparison. A comparison still
   * being made when the next is asked for fails as "Cancelled".
   */
  compare(
    id: PdfId,
    page: number,
    preset: PresetName,
    width: number,
  ): Promise<CompressCompared>;
  /** What each of its pages takes of its file, so a part cut from it can
   *  be told its size before it is saved. Takes a while on a long PDF. */
  weights(id: PdfId): Promise<PageWeights>;
  /**
   * Makes a PDF of these pages of open PDFs, at most OUT_MAX_PAGES, and
   * drags it out of the window, if the mouse button is still held, or
   * copies it as the Finder copies a file. A newer call from the same
   * window stops this one, which then fails as "Cancelled".
   */
  pagesOut(pages: OutPage[], how: OutHow): Promise<PagesOut>;
  /** The Mac's own region and language, as it writes dates ("en-GB"),
   *  which the page's own may not be. */
  locale(): Promise<string>;
  /** What it says about itself beside its pages: author, title, software,
   *  dates, other details, attachments, comments and earlier versions. */
  metadata(id: PdfId): Promise<MetadataFound>;
  /** Where a page, from 0, has anything drawn on it, with its notes, in
   *  points on it as seen; null when nothing is. */
  ink(id: PdfId, page: number): Promise<Box | null>;
}
