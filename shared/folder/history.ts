// SPDX-License-Identifier: GPL-3.0-or-later
// History in the Offlane folder: one locked file for each day, holding the
// sessions that began that day and the files they name. What is decided
// here is pure: which day a session belongs to, what of it is saved, and
// what is made of a day read back from the folder, which is untrusted.
//
// - A day is a day in UTC, so a session stays in the same file on a Mac in
//   another time zone, and is never taken in on one day and saved on
//   another.
// - Paths are saved as places (./places.ts), so a file inside the Offlane
//   folder or the home folder is found on another Mac. A path read back
//   that leaves its place, or that is hidden, names no file here.
// - Never saved: a password typed in a tool (taken out before a session is
//   kept at all), work under way (a run still going or paused), and what a
//   rename would undo (kept only with the tool's own results).
// - A large picture is left out, so a day's file stays small. The Mac that
//   takes the day in never makes one from the paths it names: whoever wrote
//   the folder chose them.
//
// No Electron, Node or React imports.
import type { Fields } from './envelope';
import { fromPlace, MAX_PATH, type PlaceRoots, toPlace } from './places';

/** How long a day is, in ms. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The earliest and latest times a session may have: from 2000 to 2200. */
const EARLIEST = Date.UTC(2000, 0, 1);
const LATEST = Date.UTC(2200, 0, 1);

/** The most sessions one day's file is read with. */
export const MAX_DAY_SESSIONS = 10_000;
/** The most files one day's file names. */
export const MAX_DAY_FILES = 50_000;
/** The most of a day's file that holds sessions, as JSON text: under what
 *  an item's file may be (MAX_ITEM_BYTES), with room for its envelope. */
export const DAY_BUDGET = 3_500_000;
/** The largest picture of a session that is saved with it. A larger one is
 *  left out, and the session shows none on the Mac that takes it in. */
export const MAX_SAVED_PICTURE = 128 * 1024;
/** The longest state a session may have, as a page saves it. */
export const MAX_STATE = 8 * 1024 * 1024;

/** What is said when History is cleared while an Offlane folder is in use. */
export const CLEARED_IN_FOLDER =
  'History is cleared from your Offlane folder too.';

/** A session's id, and a saved file's token: a UUID, as Offlane makes them. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

/** How a session's runs stand once they are over: only these are saved. */
const SETTLED = new Set(['draft', 'done', 'failed', 'cancelled']);

/** The day in UTC that `ms` falls on, as History's files are named. */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The first ms of `day` and the first of the day after; null for a day
 *  that isn't one. */
export function dayBounds(day: string): { start: number; end: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const start = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  );
  // A day such as 31 February is moved on by Date.UTC: refused.
  if (!Number.isFinite(start) || dayOf(start) !== day) return null;
  return { start, end: start + DAY_MS };
}

/** A session as the working copy has it. */
export interface DaySession {
  id: string;
  toolId: string;
  title: string;
  summary: string;
  /** What History shows of it besides its title, as JSON. */
  meta: Record<string, unknown>;
  state: string;
  createdAt: number;
  updatedAt: number;
  /** Where each of its finished runs' results are, by run. */
  results: Record<string, string[]>;
}

/** A file a session names by token, as the working copy has it. */
export interface DayFile {
  token: string;
  path: string;
  name: string;
  size: number;
  type: string;
}

/** Every saved file's token a page's state names, each once, in order. */
export function tokensIn(state: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(state);
  } catch {
    return [];
  }
  const found = new Set<string>();
  // Walked without recursion, so a deep state can't run out of stack.
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value !== 'object' || value === null) continue;
    if (!Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (record.kind === 'saved-file' && isUuid(record.token)) {
        found.add(record.token);
      }
    }
    const children = Object.values(value);
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return [...found];
}

/** A session's meta as it is saved: without runs still under way, and
 *  without a picture too large to keep. */
function savedMeta(meta: Record<string, unknown>): Fields {
  const saved: Fields = { ...meta };
  if (
    typeof saved.thumbnail !== 'string' ||
    saved.thumbnail.length > MAX_SAVED_PICTURE
  ) {
    delete saved.thumbnail;
  }
  const jobs = saved.jobs;
  if (typeof jobs === 'object' && jobs !== null && !Array.isArray(jobs)) {
    saved.jobs = Object.fromEntries(
      Object.entries(jobs).filter(([, status]) => SETTLED.has(String(status))),
    );
  } else {
    delete saved.jobs;
  }
  return saved;
}

/** Paths as places, leaving out those that can't be saved. */
function placesOf(paths: readonly string[], roots: PlaceRoots): string[] {
  const out: string[] = [];
  for (const each of paths) {
    const place = toPlace(each, roots);
    if (place !== null) out.push(place);
  }
  return out;
}

/** What is saved of one day, and how many of its sessions were left out
 *  as the day was too large. None for a day of which nothing fits. */
export interface DayToSave {
  value: Fields;
  /** When the day last changed: its latest session's. */
  changed: number;
  leftOut: number;
}

/**
 * One day of History as it is saved in the folder: its sessions in the
 * order they began, each with its results as places, and the files they
 * name. The same working copy always gives the same value, so a day is
 * written only when it changed. Should it pass DAY_BUDGET, the largest
 * sessions are left out until it fits: they stay on this Mac.
 */
export function dayToSave(
  sessions: readonly DaySession[],
  files: readonly DayFile[],
  roots: PlaceRoots,
): DayToSave | null {
  if (sessions.length === 0) return null;
  const byToken = new Map(files.map((file) => [file.token, file]));
  const saved = [...sessions]
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
    .map((session) => {
      const results: Record<string, string[]> = {};
      for (const [job, paths] of Object.entries(session.results)) {
        const places = placesOf(paths, roots);
        if (places.length > 0) results[job] = places;
      }
      const fields: Fields = {
        id: session.id,
        toolId: session.toolId,
        title: session.title,
        summary: session.summary,
        meta: savedMeta(session.meta),
        state: session.state,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      };
      if (Object.keys(results).length > 0) fields.results = results;
      return { fields, size: JSON.stringify(fields).length, session };
    });
  let kept = saved;
  let total = kept.reduce((sum, each) => sum + each.size, 0);
  let leftOut = 0;
  if (total > DAY_BUDGET) {
    const largest = [...saved].sort((a, b) => b.size - a.size);
    const dropped = new Set<(typeof saved)[number]>();
    for (const each of largest) {
      if (total <= DAY_BUDGET) break;
      dropped.add(each);
      total -= each.size;
    }
    kept = saved.filter((each) => !dropped.has(each));
    leftOut = dropped.size;
    // Nothing fits: the day isn't saved, rather than saved empty.
    if (kept.length === 0) return null;
  }
  const named = new Map<string, Fields>();
  for (const { session } of kept) {
    for (const token of tokensIn(session.state)) {
      const file = byToken.get(token);
      if (!file || named.has(token)) continue;
      const place = toPlace(file.path, roots);
      if (place === null) continue;
      named.set(token, {
        token,
        path: place,
        name: file.name,
        size: file.size,
        type: file.type,
      });
    }
  }
  const value: Fields = {
    sessions: kept.map((each) => each.fields),
    files: [...named.keys()].sort().map((token) => named.get(token)!),
  };
  const changed = Math.max(
    0,
    ...sessions.map((each) => Math.max(each.createdAt, each.updatedAt)),
  );
  return { value, changed, leftOut };
}

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;

const isTime = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= EARLIEST &&
  value < LATEST;

/** A place as it is saved; null for one that isn't. */
function checkPlace(value: unknown): string | null {
  // Read against made-up roots: only whether it is a place that stays in
  // its place is asked here; where it is comes when it is taken in.
  if (!isText(value, MAX_PATH)) return null;
  return fromPlace(value, { home: '/h', folder: '/f' }) === null ? null : value;
}

/** One session read from a day's file, checked field by field; null for
 *  one that can't be used. Its meta is checked by History's own rules. */
function checkSession(
  raw: unknown,
  bounds: { start: number; end: number },
  checkMeta: (raw: unknown) => object,
): Fields | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { id, toolId, title, summary, meta, state, createdAt, updatedAt } =
    raw as Record<string, unknown>;
  if (
    !isUuid(id) ||
    !isText(toolId, 128) ||
    toolId.length === 0 ||
    !isText(title, 100_000) ||
    !isText(summary, 100_000) ||
    !isText(state, MAX_STATE) ||
    !isTime(createdAt) ||
    !isTime(updatedAt)
  ) {
    return null;
  }
  // A session is only ever in the day it began: one in another day's file
  // was put there by someone else.
  if (createdAt < bounds.start || createdAt >= bounds.end) return null;
  let checkedMeta: Fields;
  try {
    checkedMeta = { ...checkMeta(meta) };
  } catch {
    return null;
  }
  const fields: Fields = {
    id,
    toolId,
    title: title.slice(0, 500),
    summary: summary.slice(0, 500),
    meta: checkedMeta,
    state,
    createdAt,
    updatedAt: Math.max(createdAt, updatedAt),
  };
  const { results } = raw as Record<string, unknown>;
  if (typeof results === 'object' && results !== null) {
    const kept: Record<string, string[]> = {};
    let count = 0;
    for (const [job, paths] of Object.entries(results)) {
      if (count >= 1000) break;
      if (job.length === 0 || job.length > 64 || !Array.isArray(paths)) {
        continue;
      }
      const places = paths
        .slice(0, 1000)
        .map(checkPlace)
        .filter((place): place is string => place !== null);
      if (places.length === 0) continue;
      kept[job] = places;
      count += 1;
    }
    if (count > 0) fields.results = kept;
  }
  return fields;
}

/** One file a day names, checked; null for one that can't be used. */
function checkFile(raw: unknown): Fields | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { token, path, name, size, type } = raw as Record<string, unknown>;
  const place = checkPlace(path);
  if (
    !isUuid(token) ||
    place === null ||
    !isText(name, 1024) ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    !isText(type, 256)
  ) {
    return null;
  }
  return { token, path: place, name, size, type };
}

/**
 * A day read from the folder, checked field by field: every session and
 * file it can use, in the form `dayToSave` gives. A session or file that
 * can't be used is left out; a day with no session that can be used is
 * null, and its file is left as it is.
 */
export function checkDay(
  day: string,
  value: Readonly<Fields>,
  checkMeta: (raw: unknown) => object,
): Fields | null {
  const bounds = dayBounds(day);
  if (!bounds) return null;
  const { sessions, files } = value;
  if (!Array.isArray(sessions)) return null;
  const seen = new Set<string>();
  const checked: Fields[] = [];
  for (const raw of sessions.slice(0, MAX_DAY_SESSIONS)) {
    const session = checkSession(raw, bounds, checkMeta);
    if (!session || seen.has(session.id as string)) continue;
    seen.add(session.id as string);
    checked.push(session);
  }
  if (checked.length === 0) return null;
  const tokens = new Set<string>();
  const named: Fields[] = [];
  if (Array.isArray(files)) {
    for (const raw of files.slice(0, MAX_DAY_FILES)) {
      const file = checkFile(raw);
      if (!file || tokens.has(file.token as string)) continue;
      tokens.add(file.token as string);
      named.push(file);
    }
  }
  return { sessions: checked, files: named };
}

/** Whether a path is one a file read from the folder may be at: none of
 *  its parts hidden, so a folder someone was given can't point History at
 *  a key or a setting. */
export function isPlainPath(path: string): boolean {
  return path
    .split('/')
    .filter((part) => part !== '')
    .every((part) => !part.startsWith('.'));
}

/** Where a path saved as a place is on this Mac; null where it can't be,
 *  or is a hidden one. */
export function pathHere(place: unknown, roots: PlaceRoots): string | null {
  const found = fromPlace(place, roots);
  return found !== null && isPlainPath(found) ? found : null;
}
