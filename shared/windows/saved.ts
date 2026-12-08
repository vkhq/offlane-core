// SPDX-License-Identifier: GPL-3.0-or-later
// What Window Layouts keeps of the person's own: saved layouts, each every
// window that was open with its app, its title and where it was, and
// custom commands, each a named part of a display. Also how a saved
// layout's windows are found again once their titles have changed, and how
// the forms that make them are read. Only the rules: the core keeps them
// and moves the windows. No Electron, Node or React imports, so the pages,
// the core and the unit tests all load it.
import {
  type ExactSize,
  isExactPlace,
  type Part,
  type Rect,
  readRect,
} from './layout';

/** One window of a saved layout. */
export interface SavedWindow {
  /** Its app, by bundle id, and the app's name to show. */
  bundleId: string;
  app: string;
  /** Its title as it was saved, which it is found again by. */
  title: string;
  frame: Rect;
}

export interface SavedLayout {
  id: string;
  name: string;
  windows: SavedWindow[];
}

export interface CustomCommand {
  id: string;
  name: string;
  part: Part;
}

/** All Window Layouts keeps. */
export interface WindowSets {
  layouts: SavedLayout[];
  commands: CustomCommand[];
}

export const NO_WINDOW_SETS: WindowSets = { layouts: [], commands: [] };

/** The most of each kept: far more than anyone lays out by hand. */
export const MAX_LAYOUTS = 30;
export const MAX_LAYOUT_WINDOWS = 40;
export const MAX_CUSTOM_COMMANDS = 50;
export const MAX_NAME = 60;
const MAX_TITLE = 300;
const MAX_BUNDLE_ID = 255;

const LAYOUT_START = 'window-layout:';
const COMMAND_START = 'window-command:';
const ID = /^[a-z0-9]{8,32}$/;

/** A saved layout's or custom command's id is made by the core; this is
 *  what one looks like. */
export const isSetId = (id: unknown): id is string =>
  typeof id === 'string' && ID.test(id);

export const layoutItemId = (id: string) => `${LAYOUT_START}${id}`;
export const commandItemId = (id: string) => `${COMMAND_START}${id}`;

/** What a launcher row's id names, if it is one of these; whether it is
 *  still kept is the core's to say. */
export function windowSetOf(
  itemId: string,
): { kind: 'layout' | 'command'; id: string } | null {
  for (const [start, kind] of [
    [LAYOUT_START, 'layout'],
    [COMMAND_START, 'command'],
  ] as const) {
    if (itemId.startsWith(start)) {
      const id = itemId.slice(start.length);
      return ID.test(id) ? { kind, id } : null;
    }
  }
  return null;
}

// ---- Reading what was kept, which is checked as it is read

const isText = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.length <= most && !/[\p{Cc}]/u.test(value);

/** A name: some words, on one line, not too long. */
const isName = (value: unknown): value is string =>
  isText(value, MAX_NAME) && value.trim() !== '' && value === value.trim();

/** A part of a display, each fraction within it; null if it isn't one. */
export function readPart(value: unknown): Part | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y, width, height } = value as Record<string, unknown>;
  const all = [x, y, width, height];
  if (!all.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return null;
  }
  const part = { x, y, width, height } as Part;
  return part.x >= 0 &&
    part.y >= 0 &&
    part.width > 0 &&
    part.height > 0 &&
    part.x + part.width <= 1 + 1e-9 &&
    part.y + part.height <= 1 + 1e-9
    ? part
    : null;
}

function readSavedWindow(value: unknown): SavedWindow | null {
  if (!value || typeof value !== 'object') return null;
  const { bundleId, app, title, frame } = value as Record<string, unknown>;
  const rect = readRect(frame);
  if (
    !isText(bundleId, MAX_BUNDLE_ID) ||
    bundleId === '' ||
    !isText(app, MAX_NAME * 2) ||
    !isText(title, MAX_TITLE) ||
    !rect
  ) {
    return null;
  }
  return { bundleId, app, title, frame: rect };
}

/** What was kept, made sound: each id and each name once, every window
 *  and part whole, and no more than there may be. Never throws. */
export function readWindowSets(value: unknown): WindowSets {
  if (!value || typeof value !== 'object') {
    return { layouts: [], commands: [] };
  }
  const { layouts, commands } = value as Record<string, unknown>;
  const ids = new Set<string>();
  const fresh = (id: unknown, name: unknown, names: Set<string>) =>
    isSetId(id) &&
    !ids.has(id) &&
    isName(name) &&
    !names.has(name.toLowerCase());
  const sets: WindowSets = { layouts: [], commands: [] };
  const layoutNames = new Set<string>();
  for (const one of Array.isArray(layouts) ? (layouts as unknown[]) : []) {
    if (sets.layouts.length === MAX_LAYOUTS) break;
    if (!one || typeof one !== 'object') continue;
    const { id, name, windows } = one as Record<string, unknown>;
    if (!fresh(id, name, layoutNames) || !Array.isArray(windows)) continue;
    const read = (windows as unknown[])
      .slice(0, MAX_LAYOUT_WINDOWS)
      .flatMap((window) => readSavedWindow(window) ?? []);
    if (read.length === 0) continue;
    ids.add(id as string);
    layoutNames.add((name as string).toLowerCase());
    sets.layouts.push({
      id: id as string,
      name: name as string,
      windows: read,
    });
  }
  const commandNames = new Set<string>();
  for (const one of Array.isArray(commands) ? (commands as unknown[]) : []) {
    if (sets.commands.length === MAX_CUSTOM_COMMANDS) break;
    if (!one || typeof one !== 'object') continue;
    const { id, name, part } = one as Record<string, unknown>;
    const read = readPart(part);
    if (!fresh(id, name, commandNames) || !read) continue;
    ids.add(id as string);
    commandNames.add((name as string).toLowerCase());
    sets.commands.push({ id: id as string, name: name as string, part: read });
  }
  return sets;
}

// ---- The windows open now, as the native part listed them

/** A window open now, to be laid out: its app, and which of the app's
 *  windows it is, by its place in the app's list and its title. */
export interface OpenWindow {
  pid: number;
  bundleId: string;
  app: string;
  index: number;
  title: string;
  frame: Rect;
}

/** The most windows read: more than anyone lays out. */
const MAX_OPEN = 200;

/**
 * The windows the native part listed, app by app, each checked: those
 * minimised or in full screen are left out, as they can't be laid out, and
 * so are the apps `skip` names (Offlane's own). Anything misshapen is left
 * out too.
 */
export function readOpenWindows(
  listed: unknown,
  skip: (bundleId: string) => boolean = () => false,
): OpenWindow[] {
  if (!Array.isArray(listed)) return [];
  const open: OpenWindow[] = [];
  for (const one of listed as unknown[]) {
    if (!one || typeof one !== 'object') continue;
    const { pid, bundleId, name, windows } = one as Record<string, unknown>;
    if (
      typeof pid !== 'number' ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !isText(bundleId, MAX_BUNDLE_ID) ||
      bundleId === '' ||
      skip(bundleId) ||
      !Array.isArray(windows)
    ) {
      continue;
    }
    const app = isText(name, MAX_NAME * 2) ? name : bundleId;
    (windows as unknown[]).forEach((window, index) => {
      if (open.length >= MAX_OPEN) return;
      const frame = readRect(window);
      if (!frame) return;
      const { title, minimised, fullScreen } = window as Record<
        string,
        unknown
      >;
      if (minimised === true || fullScreen === true) return;
      open.push({
        pid,
        bundleId,
        app,
        index,
        title: typeof title === 'string' ? title.slice(0, MAX_TITLE) : '',
        frame,
      });
    });
  }
  return open;
}

// ---- Finding a saved window again

/** A title with what changes on its own taken out: marks of an edited
 *  document, counts and numbers, case and spacing. */
export function plainTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s—–-]*\(?edited\)?\s*$/u, '')
    .replace(/^[\s*•]+/u, '')
    .replace(/\d+/gu, '#')
    .replace(/\s+/gu, ' ')
    .trim();
}

const wordsOf = (title: string): Set<string> =>
  new Set(
    plainTitle(title)
      .split(/[^\p{L}\p{N}#]+/u)
      .filter((word) => word.length > 1 && word !== '#'),
  );

/**
 * How well a window's title now fits one saved: 4 for the same title, 3
 * for the same once counts and edits are taken out, between 1 and 2 for
 * some words in common, and 0 for none.
 */
export function titleScore(saved: string, now: string): number {
  if (saved !== '' && saved === now) return 4;
  const a = plainTitle(saved);
  if (a !== '' && a === plainTitle(now)) return 3;
  const one = wordsOf(saved);
  const other = wordsOf(now);
  let shared = 0;
  for (const word of one) if (other.has(word)) shared += 1;
  if (shared === 0) return 0;
  return 1 + shared / (one.size + other.size - shared);
}

/**
 * Which open window each saved one goes to: only a window of the same app,
 * and each at most once. Titles that fit best are paired first. A saved
 * window whose title fits none still takes a window of its app left over,
 * in the order both were listed, so a layout still lays out an app whose
 * titles have all changed. Saved windows whose app has none left over are
 * left out. In the order of the saved windows.
 */
export function matchLayout(
  saved: readonly Pick<SavedWindow, 'bundleId' | 'title'>[],
  open: readonly Pick<OpenWindow, 'bundleId' | 'title'>[],
): { saved: number; open: number }[] {
  const pairs: { saved: number; open: number; score: number }[] = [];
  saved.forEach((one, s) =>
    open.forEach((window, o) => {
      if (window.bundleId !== one.bundleId) return;
      const score = titleScore(one.title, window.title);
      if (score > 0) pairs.push({ saved: s, open: o, score });
    }),
  );
  pairs.sort(
    (a, b) => b.score - a.score || a.saved - b.saved || a.open - b.open,
  );
  const toOpen = new Map<number, number>();
  const taken = new Set<number>();
  for (const pair of pairs) {
    if (toOpen.has(pair.saved) || taken.has(pair.open)) continue;
    toOpen.set(pair.saved, pair.open);
    taken.add(pair.open);
  }
  saved.forEach((one, s) => {
    if (toOpen.has(s)) return;
    const o = open.findIndex(
      (window, place) => !taken.has(place) && window.bundleId === one.bundleId,
    );
    if (o < 0) return;
    toOpen.set(s, o);
    taken.add(o);
  });
  return [...toOpen]
    .map(([s, o]) => ({ saved: s, open: o }))
    .sort((a, b) => a.saved - b.saved);
}

// ---- The forms

/** Why a name can't be used; null if it can. `taken` are the other names
 *  of its kind. */
export function nameProblem(
  name: string,
  taken: readonly string[],
): string | null {
  if (name === '') return 'Give it a name';
  if (name.length > MAX_NAME) return `Use up to ${MAX_NAME} letters`;
  if (/[\p{Cc}]/u.test(name)) return 'Use letters, digits and spaces';
  return taken.some((one) => one.toLowerCase() === name.toLowerCase())
    ? 'There is one with that name already'
    : null;
}

/**
 * A fraction as a person writes it: "1/3", "33%", "0.5", or 0 or 1; null
 * for anything else, or for one outside 0 to 1.
 */
export function readFraction(text: string): number | null {
  const written = text.trim().replace(/\s+/gu, '');
  let value: number;
  const over = /^(\d{1,3})\/(\d{1,3})$/u.exec(written);
  const percent = /^(\d{1,3}(?:\.\d{1,4})?)%$/u.exec(written);
  if (over) {
    const below = Number(over[2]);
    if (below === 0) return null;
    value = Number(over[1]) / below;
  } else if (percent) {
    value = Number(percent[1]) / 100;
  } else if (/^(?:0|1|0?\.\d{1,6}|1\.0{1,6})$/u.test(written)) {
    value = Number(written);
  } else {
    return null;
  }
  return value >= 0 && value <= 1 ? value : null;
}

const FRACTION_HINT = 'Use a fraction such as 1/3, 33% or 0.5';

/** A custom command's part, read from its form's left, top, width and
 *  height; or what is wrong, by field. */
export function readPartForm(
  values: Record<string, string | boolean>,
): { part: Part } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const read: Record<string, number> = {};
  for (const field of ['left', 'top', 'width', 'height'] as const) {
    const text = values[field];
    const value = typeof text === 'string' ? readFraction(text) : null;
    if (value === null) errors[field] = FRACTION_HINT;
    else if ((field === 'width' || field === 'height') && value === 0) {
      errors[field] = 'Use more than 0';
    } else read[field] = value;
  }
  if (Object.keys(errors).length > 0) return { errors };
  if (read.left + read.width > 1 + 1e-9) {
    errors.width = 'The left and the width come to more than the display';
  }
  if (read.top + read.height > 1 + 1e-9) {
    errors.height = 'The top and the height come to more than the display';
  }
  if (Object.keys(errors).length > 0) return { errors };
  return {
    part: { x: read.left, y: read.top, width: read.width, height: read.height },
  };
}

/** The smallest and largest size Exact Size takes, in points. */
export const MIN_EXACT = 50;
export const MAX_EXACT = 16384;

/** A whole number of points between `least` and `most`, or null. */
function readPoints(text: unknown, least: number, most: number): number | null {
  if (typeof text !== 'string' || !/^\s*\d{1,5}\s*$/u.test(text)) return null;
  const value = Number(text.trim());
  return value >= least && value <= most ? value : null;
}

/** What Exact Size's form asks for, or what is wrong, by field. X and Y
 *  are read only for a place at a point. */
export function readExactForm(
  values: Record<string, string | boolean>,
): { size: ExactSize } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const size = `Use a whole number of points, from ${MIN_EXACT} to ${MAX_EXACT}`;
  const width = readPoints(values.width, MIN_EXACT, MAX_EXACT);
  const height = readPoints(values.height, MIN_EXACT, MAX_EXACT);
  if (width === null) errors.width = size;
  if (height === null) errors.height = size;
  const place = values.place;
  if (!isExactPlace(place)) errors.place = 'Choose where it goes';
  let at: { x?: number; y?: number } = {};
  if (place === 'at') {
    const point = 'Use a whole number of points from the top left';
    const x = readPoints(values.x, 0, MAX_EXACT);
    const y = readPoints(values.y, 0, MAX_EXACT);
    if (x === null) errors.x = point;
    if (y === null) errors.y = point;
    at = { ...(x !== null && { x }), ...(y !== null && { y }) };
  }
  if (
    Object.keys(errors).length > 0 ||
    width === null ||
    height === null ||
    !isExactPlace(place)
  ) {
    return { errors };
  }
  return { size: { width, height, place, ...at } };
}
