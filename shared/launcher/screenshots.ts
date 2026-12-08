// SPDX-License-Identifier: GPL-3.0-or-later
// What is decided about screenshots and screen recordings found on this Mac,
// to find them again by the text in them: which files count, what changed
// between two looks, how long a picture that couldn't be read waits before
// it is tried again, and how a list of them is asked for a page at a time.
// Nothing here reads a file or runs a program.
import type { HelperErrorCode, RecognizedLine } from '../helper/protocol';

/** A screenshot, or a recording of the screen. */
export type CaptureKind = 'picture' | 'recording';

/** Where a capture is with having its text read: still to be read, read
 *  (a recording is at once, as only its name is searched), or given up on. */
export type CaptureState = 'waiting' | 'read' | 'failed';

/** The engines a picture's text is read with, in the order they are tried:
 *  macOS's own, then Tesseract where it is downloaded. */
export const TEXT_ENGINES = ['macos', 'tesseract'] as const;
export type TextEngine = (typeof TEXT_ENGINES)[number];

/** The most captures kept track of: far more than anyone keeps, and few
 *  enough that a look at all of them stays quick. */
export const MAX_CAPTURES = 50_000;

/** How much of a picture's text is kept and searched, in characters. */
export const MAX_TEXT = 20_000;

/** The longest path taken, in characters, as macOS allows no longer. */
const MAX_PATH = 1024;

const PICTURES = new Set([
  'png',
  'jpg',
  'jpeg',
  'heic',
  'tiff',
  'tif',
  'gif',
  'bmp',
]);
const RECORDINGS = new Set(['mov', 'mp4']);

/** A file's name, without its folders. */
export function captureName(file: string): string {
  return file.slice(file.lastIndexOf('/') + 1);
}

/** What a capture is, by its name's ending; null for a file that is
 *  neither a picture whose text can be read nor a recording. */
export function captureKind(file: string): CaptureKind | null {
  const name = captureName(file);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const ending = name.slice(dot + 1).toLowerCase();
  if (PICTURES.has(ending)) return 'picture';
  if (RECORDINGS.has(ending)) return 'recording';
  return null;
}

/**
 * The files Spotlight listed, from its answer with a NUL after each path:
 * only whole paths of pictures and recordings, each once, and no more than
 * MAX_CAPTURES of them.
 */
export function listedCaptures(output: string): string[] {
  const seen = new Set<string>();
  for (const file of output.split('\0')) {
    if (seen.size >= MAX_CAPTURES) break;
    if (!file.startsWith('/') || file.length > MAX_PATH) continue;
    if (captureKind(file) === null) continue;
    seen.add(file);
  }
  return [...seen];
}

/** A capture as it is on disk now. Times are in milliseconds. */
export interface FoundCapture {
  path: string;
  kind: CaptureKind;
  /** When the file was made: when the capture was taken. */
  created: number;
  modified: number;
  size: number;
}

/** A capture as the index has it. */
export interface KnownCapture extends FoundCapture {
  id: number;
}

/** What a look at the disk changes in the index. */
export interface ScanChanges {
  added: FoundCapture[];
  /** Renamed or moved: the same capture at another path, so its text is
   *  kept and it isn't read again. */
  moved: { id: number; to: FoundCapture }[];
  /** Written again in place: its text is read again. */
  changed: { id: number; now: FoundCapture }[];
  /** Deleted, or no longer something to index. */
  removed: number[];
}

const sameFile = (a: FoundCapture, b: FoundCapture) =>
  a.kind === b.kind && a.size === b.size && a.created === b.created;

/**
 * What to change in the index so it matches the disk. `found` is what was
 * listed and is there; `still` holds the known paths that weren't listed
 * but whose files exist all the same, which are kept: Spotlight may be
 * rebuilding, and only a file that is gone leaves the index.
 */
export function scanChanges(
  known: readonly KnownCapture[],
  found: readonly FoundCapture[],
  still: ReadonlySet<string>,
): ScanChanges {
  const changes: ScanChanges = {
    added: [],
    moved: [],
    changed: [],
    removed: [],
  };
  const byPath = new Map(known.map((one) => [one.path, one]));
  const listed = new Set<string>();
  const fresh: FoundCapture[] = [];
  for (const one of found) {
    if (listed.has(one.path)) continue;
    listed.add(one.path);
    const before = byPath.get(one.path);
    if (!before) fresh.push(one);
    else if (before.modified !== one.modified || before.size !== one.size) {
      changes.changed.push({ id: before.id, now: one });
    }
  }
  const gone = known.filter(
    (one) => !listed.has(one.path) && !still.has(one.path),
  );
  for (const one of fresh) {
    const at = gone.findIndex((old) => sameFile(old, one));
    if (at === -1) changes.added.push(one);
    else changes.moved.push({ id: gone.splice(at, 1)[0].id, to: one });
  }
  changes.removed = gone.map((one) => one.id);
  return changes;
}

/** How long a picture that couldn't be read waits before each next try:
 *  it may still have been being written, or the engine was busy. */
export const RETRY_AFTER_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  3 * 3_600_000,
];

/**
 * How long to wait after the try that made it `tries` failed ones; null
 * once it has been tried as often as it will be, and is given up on until
 * the file changes.
 */
export function retryAfter(tries: number): number | null {
  if (!Number.isSafeInteger(tries) || tries < 1) return RETRY_AFTER_MS[0];
  return RETRY_AFTER_MS[tries - 1] ?? null;
}

/** How long nothing is read after no engine could be used, by how many
 *  times in a row that has happened: the last wait is repeated from then
 *  on, as an engine may be downloaded at any time. */
export const ENGINE_WAIT_MS: readonly number[] = [
  60_000,
  10 * 60_000,
  3_600_000,
];

export function engineWait(failures: number): number {
  const at = Math.max(1, Math.floor(failures) || 1) - 1;
  return ENGINE_WAIT_MS[Math.min(at, ENGINE_WAIT_MS.length - 1)];
}

/** Whose fault a failed read was: the picture's, which is then tried a few
 *  more times and given up on; or the engine's, which costs the picture
 *  nothing and holds the whole queue back for a while. */
export type ReadBlame = 'picture' | 'engine';

/** Whose fault an engine's failure was, by its code. An engine that isn't
 *  on this Mac, isn't turned on or isn't ready says nothing of the
 *  picture. */
export function readBlame(code: HelperErrorCode): ReadBlame {
  switch (code) {
    case 'unsupported-os':
    case 'not-enabled':
    case 'not-eligible':
    case 'model-not-ready':
    case 'language-missing':
    case 'language-unsupported':
      return 'engine';
    default:
      return 'picture';
  }
}

/** Whose fault it was when every engine failed: the picture's if any
 *  engine that could run found fault with it. */
export function overallBlame(blames: readonly ReadBlame[]): ReadBlame {
  return blames.includes('picture') ? 'picture' : 'engine';
}

/** The text of a picture from its recognized lines, a line each, in the
 *  order found, and no more than MAX_TEXT of it. */
export function textOfLines(lines: readonly RecognizedLine[]): string {
  const text = lines
    .map((line) => line.text.trim())
    .filter(Boolean)
    .join('\n');
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

/** How many captures a page holds when it isn't said, and at most: a page
 *  of the most, with the longest paths, stays well under what one answer
 *  on the socket may hold. */
export const PAGE_SIZE = 60;
export const MAX_PAGE_SIZE = 200;

/** A page of captures, newest first. */
export interface CapturePageRequest {
  /** Words to find in a picture's text or any capture's name; all of them
   *  when empty. */
  query?: string;
  kind?: CaptureKind;
  /** Only those taken at or after this time, and before that one, in
   *  milliseconds; any time without. */
  since?: number;
  before?: number;
  /** Where the page before ended, as it said; the first page without. */
  cursor?: string;
  limit?: number;
}

export interface CaptureItem {
  id: number;
  path: string;
  name: string;
  kind: CaptureKind;
  created: number;
  size: number;
  state: CaptureState;
}

export interface CapturePage {
  items: CaptureItem[];
  /** The cursor for the page after this one; null on the last. */
  next: string | null;
}

/** Where a page ended: the last capture's time and id, which order them. */
export interface PagePlace {
  created: number;
  id: number;
}

export function pageCursor(place: PagePlace): string {
  return `${place.created}.${place.id}`;
}

/** The place a cursor names; null if it isn't one of ours. */
export function readCursor(cursor: string): PagePlace | null {
  const match = /^(\d{1,16})\.(\d{1,16})$/.exec(cursor);
  if (!match) return null;
  const created = Number(match[1]);
  const id = Number(match[2]);
  if (!Number.isSafeInteger(created) || !Number.isSafeInteger(id)) return null;
  return { created, id };
}

/** The longest search taken, in characters. */
const MAX_QUERY = 200;

/**
 * A page request from a client, which is untrusted: only what it may hold,
 * of the right kind, with the limit within bounds. Throws for anything
 * else, a cursor that isn't one of ours too.
 */
export function checkPageRequest(raw: unknown): {
  query: string;
  kind: CaptureKind | null;
  since: number | null;
  before: number | null;
  after: PagePlace | null;
  limit: number;
} {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Not a page request');
  }
  const { query, kind, since, before, cursor, limit, ...rest } = raw as Record<
    string,
    unknown
  >;
  if (Object.keys(rest).length > 0) throw new Error('Not a page request');
  if (query !== undefined && typeof query !== 'string') {
    throw new Error('Not a search');
  }
  if (kind !== undefined && kind !== 'picture' && kind !== 'recording') {
    throw new Error('Not a kind of capture');
  }
  for (const time of [since, before]) {
    if (
      time !== undefined &&
      (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0)
    ) {
      throw new Error('Not a time');
    }
  }
  let after: PagePlace | null = null;
  if (cursor !== undefined) {
    after = typeof cursor === 'string' ? readCursor(cursor) : null;
    if (!after) throw new Error('Not a cursor');
  }
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
  ) {
    throw new Error('Not a limit');
  }
  return {
    query: (query ?? '').slice(0, MAX_QUERY),
    kind: kind ?? null,
    since: (since as number | undefined) ?? null,
    before: (before as number | undefined) ?? null,
    after,
    limit: Math.min(limit ?? PAGE_SIZE, MAX_PAGE_SIZE),
  };
}
