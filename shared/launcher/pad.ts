// SPDX-License-Identifier: GPL-3.0-or-later
// Pad: pages of Markdown, kept in the launcher's encrypted database and found
// from main search. Its limits, how a page's title is had from its text, how
// long the bin keeps a page, how a list is paged, which pictures a page's
// text refers to, and what a picture's first bytes say it is. No Electron,
// Node or React imports, so the core, the app's pages and the tests all load
// it.
import type { ActionId, LauncherItem, ScoredItem } from './types';

/** The most pages kept, the bin's among them. */
export const MAX_PAD_PAGES = 10_000;
/** The longest title. */
export const MAX_PAD_TITLE = 200;
/** The most a page's text may take as JSON, in bytes: one page, with its
 *  facts, always fits in one answer, which the socket caps at 1 MiB. */
export const MAX_PAD_TEXT_BYTES = 512 * 1024;
/** How many characters of a page's text its row shows. */
export const PAD_PREVIEW = 140;

/** How long the bin keeps a page, and a picture its page no longer shows. */
export const PAD_BIN_DAYS = 30;
export const PAD_BIN_MS = PAD_BIN_DAYS * 24 * 60 * 60 * 1000;

/** How many pages a list answers with when not told, and the most. */
export const PAD_LIST_PAGE = 50;
export const MAX_PAD_LIST_PAGE = 200;
/** The longest search. */
export const MAX_PAD_QUERY = 500;

/** The largest picture: one answer's binary frame carries it whole. */
export const MAX_PAD_PICTURE_BYTES = 15 * 1024 * 1024;
/** The most of a picture sent in one call, before base64: with base64's
 *  third more, well inside one message. */
export const MAX_PAD_PICTURE_PART = 512 * 1024;
/** The most pictures one page may have. */
export const MAX_PAD_PICTURES = 500;

/** Where a page found by its text alone, not its title, is placed in main
 *  search: below any good match by name, above the weakest. */
export const PAD_TEXT_SCORE = 0.3;
/** The most pages main search shows. */
export const PAD_FOUND = 8;

/** What can be done to a page's row, the first being what ↵ does. */
export const PAD_ACTIONS = [
  'open-pad-page',
  'copy-pad-page',
  'delete-pad-page',
  'reset-ranking',
] as const satisfies readonly ActionId[];

/** A page as a list shows it: never its whole text. */
export interface PadSummary {
  id: string;
  title: string;
  /** The start of its text, on one line. */
  preview: string;
  created: number;
  updated: number;
  pinned: boolean;
  /** When it was put in the bin; null while it is not there. */
  deleted: number | null;
}

/** A page with its text. */
export interface PadPage extends PadSummary {
  text: string;
}

/** One part of a list. `next` asks for the part after it; null at the end. */
export interface PadList {
  pages: PadSummary[];
  next: string | null;
}

/** The kinds of picture a page may hold, by their media type. */
export const PAD_PICTURE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/heic',
] as const;
export type PadPictureType = (typeof PAD_PICTURE_TYPES)[number];

export const isPadPictureType = (value: unknown): value is PadPictureType =>
  typeof value === 'string' &&
  (PAD_PICTURE_TYPES as readonly string[]).includes(value);

// Random, so neither says anything of what it names.
const PAGE_ID = /^[0-9a-f]{32}$/;
const PAD_ITEM_ID = /^pad:([0-9a-f]{32})$/;

export const isPadId = (value: unknown): value is string =>
  typeof value === 'string' && PAGE_ID.test(value);

export const padItemId = (id: string) => `pad:${id}`;

/** The page behind a row of main search, or null for any other item id. */
export function padIdOf(itemId: unknown): string | null {
  if (typeof itemId !== 'string') return null;
  return PAD_ITEM_ID.exec(itemId)?.[1] ?? null;
}

/** How a page's text refers to one of its pictures, in a Markdown image:
 *  `![](pad-picture:<id>)`. */
export const PAD_PICTURE_SCHEME = 'pad-picture:';
export const padPictureRef = (id: string) => `${PAD_PICTURE_SCHEME}${id}`;

const PICTURE_REF = /pad-picture:([0-9a-f]{32})/g;

/** The pictures a page's text refers to, by id. */
export function pictureRefs(text: string): Set<string> {
  return new Set([...text.matchAll(PICTURE_REF)].map((match) => match[1]));
}

/** Text on one line, with nothing in it that changes the order it is shown
 *  in, and its spaces run together. */
const oneLine = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** A line of Markdown as words: without the marks that make it a heading,
 *  a list item, a task or a quote, nor those around emphasis and code, and
 *  a link or picture as its words alone. */
function plainLine(line: string): string {
  return line
    .replace(/^\s{0,3}(#{1,6}(\s+|$)|>\s*)+/, '')
    .replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`]+/g, '')
    .replace(/\s#+\s*$/, '');
}

/** A title as it is kept: on one line, and no longer than it may be. */
export function padTitle(title: string): string {
  const line = oneLine(title);
  return line.length > MAX_PAD_TITLE
    ? `${line.slice(0, MAX_PAD_TITLE - 1).trimEnd()}…`
    : line;
}

/** The title a page gets from its text when it isn't given one: its first
 *  line with words in it, or "Untitled". */
export function titleFromText(text: string): string {
  for (const line of text.split('\n')) {
    // A fence opens code, which says little of the page as a title.
    if (/^\s*(```|~~~)/.test(line)) continue;
    const plain = padTitle(plainLine(line));
    if (plain) return plain;
  }
  return 'Untitled';
}

/** The start of a page's text, as its row shows it: without the line its
 *  title came from, and without Markdown's marks. */
export function padPreview(text: string, title: string): string {
  const lines = text.split('\n').map((line) => oneLine(plainLine(line)));
  const first = lines.findIndex(Boolean);
  const rest =
    first >= 0 && lines[first] === title ? lines.slice(first + 1) : lines;
  const joined = rest.filter(Boolean).join(' ');
  return joined.length > PAD_PREVIEW
    ? `${joined.slice(0, PAD_PREVIEW - 1).trimEnd()}…`
    : joined;
}

const encoder = new TextEncoder();

/** What is wrong with a page's text, or null. */
export function padTextProblem(text: unknown): string | null {
  if (typeof text !== 'string') return 'A page’s text must be text';
  // Measured as it is sent: JSON escapes some characters into several.
  if (encoder.encode(JSON.stringify(text)).length > MAX_PAD_TEXT_BYTES) {
    return 'That page is too long to keep';
  }
  return null;
}

/** Whether a page in the bin has been there long enough to go for good. */
export const binExpired = (deleted: number | null, now: number) =>
  deleted !== null && now - deleted >= PAD_BIN_MS;

/** In the bin, the latest deleted first: a pin counts only out of it. */
const pinnedInList = (page: Pick<PadSummary, 'pinned' | 'deleted'>) =>
  page.deleted === null && page.pinned;
const at = (page: Pick<PadSummary, 'updated' | 'deleted'>) =>
  page.deleted ?? page.updated;

/** The order pages are listed in: pinned first, then the latest changed,
 *  then by id, so that the order is total and a cursor finds its place. */
export function comparePages(
  a: Pick<PadSummary, 'id' | 'pinned' | 'updated' | 'deleted'>,
  b: Pick<PadSummary, 'id' | 'pinned' | 'updated' | 'deleted'>,
): number {
  return (
    Number(pinnedInList(b)) - Number(pinnedInList(a)) ||
    at(b) - at(a) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Where a list goes on from: the last page it gave. */
interface Cursor {
  pinned: boolean;
  at: number;
  id: string;
}

/** A cursor as it is handed out. It says only where in the order the last
 *  page was, which the caller had been given already. */
export const padCursor = (page: PadSummary): string =>
  `${pinnedInList(page) ? 1 : 0}.${at(page)}.${page.id}`;

const CURSOR = /^([01])\.(\d{1,16})\.([0-9a-f]{32})$/;

/** A cursor handed back, or null if it isn't one. */
export function readPadCursor(value: unknown): Cursor | null {
  if (typeof value !== 'string') return null;
  const match = CURSOR.exec(value);
  if (!match) return null;
  const at = Number(match[2]);
  if (!Number.isSafeInteger(at)) return null;
  return { pinned: match[1] === '1', at, id: match[3] };
}

/**
 * One part of a list of pages: those in the bin, or those not, in their
 * order, after the cursor's place if one is given. A cursor whose page has
 * changed or gone since still finds its place, as it holds where the page
 * was, not the page.
 */
export function pagePart(
  pages: readonly PadSummary[],
  {
    bin,
    cursor,
    limit,
  }: { bin: boolean; cursor: Cursor | null; limit: number },
): PadList {
  const after = cursor && {
    id: cursor.id,
    pinned: cursor.pinned,
    updated: cursor.at,
    deleted: bin ? cursor.at : null,
  };
  const listed = pages
    .filter((page) => (page.deleted !== null) === bin)
    .filter((page) => !after || comparePages(after, page) < 0)
    .sort(comparePages);
  const part = listed.slice(0, limit);
  return {
    pages: part,
    next: listed.length > limit ? padCursor(part[part.length - 1]) : null,
  };
}

/** The pictures a page has that its text no longer shows, and those it
 *  shows again: the first are kept for the bin's time, then go. */
export function pictureChanges(
  pictures: readonly { id: string; unused: number | null }[],
  text: string,
): { unused: string[]; used: string[] } {
  const shown = pictureRefs(text);
  return {
    unused: pictures
      .filter(({ id, unused }) => unused === null && !shown.has(id))
      .map(({ id }) => id),
    used: pictures
      .filter(({ id, unused }) => unused !== null && shown.has(id))
      .map(({ id }) => id),
  };
}

const startsWith = (bytes: Uint8Array, ...values: number[]) =>
  values.every((value, index) => bytes[index] === value);

const ascii = (bytes: Uint8Array, start: number, text: string) =>
  [...text].every((char, index) => bytes[start + index] === char.charCodeAt(0));

/** What a picture's first bytes say it is, or null if none of the kinds a
 *  page may hold. What it was said to be is never taken on trust. */
export function sniffPicture(bytes: Uint8Array): PadPictureType | null {
  if (startsWith(bytes, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return 'image/png';
  }
  if (startsWith(bytes, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a')) {
    return 'image/gif';
  }
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return 'image/webp';
  if (
    ascii(bytes, 4, 'ftyp') &&
    ['heic', 'heix', 'mif1', 'msf1', 'heim', 'heis'].some((brand) =>
      ascii(bytes, 8, brand),
    )
  ) {
    return 'image/heic';
  }
  return null;
}

/**
 * Pages for main search: those whose title matches, as ranked, then those
 * whose text has every word typed, in the order given, each once, and no
 * more than `limit` in all.
 */
export function padMatches(
  byTitle: readonly ScoredItem[],
  byText: readonly LauncherItem[],
  limit = PAD_FOUND,
): ScoredItem[] {
  const named = new Set(byTitle.map(({ item }) => item.id));
  return [
    ...byTitle,
    ...byText
      .filter(({ id }) => !named.has(id))
      .map((item) => ({ item, score: PAD_TEXT_SCORE })),
  ].slice(0, limit);
}
