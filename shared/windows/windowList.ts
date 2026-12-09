// SPDX-License-Identifier: GPL-3.0-or-later
// Window List: every open window the system reports, searchable in the
// launcher, the one used most lately first. The core's native part lists
// the windows (with their titles where Accessibility or Screen Recording
// gives them), raises, closes, minimises and moves one, and takes a
// window's picture where Screen Recording is allowed. Which windows are
// listed, in what order, how they are found and what their rows say is
// decided here. No Electron, Node or React imports, so the launcher page,
// the core and the unit tests all load it.
import { normalize } from '../launcher/normalize';
import { MIN_MATCH, matchQuality, type Strictness } from '../launcher/rank';
import type { ActionId, LauncherItem } from '../launcher/types';
import type { GridKey, GridSection, ViewSection } from '../launcher/views';
import {
  carried,
  clampTo,
  type Display,
  displayOf,
  displayOrder,
  type LayoutWindow,
  type Rect,
  readRect,
} from './layout';

export const WINDOW_LIST_COMMAND = {
  id: 'command:search-windows',
  title: 'Search Windows',
  keywords: [
    'window list',
    'switch window',
    'open windows',
    'spaces',
    'switcher',
    'focus',
  ],
} as const;

/** The most windows read: far more than anyone has open. */
export const MAX_WINDOWS = 500;

/** The smallest a window may be, either way, and be listed: smaller ones
 *  are an app's own bits (a palette's handle, a drag image), not windows
 *  a person switches to. */
export const MIN_WINDOW_SIDE = 50;

/** The windows of the order of use remembered, at most. */
export const MAX_REMEMBERED = 1000;

/** How long the native part may take to list the windows. */
export const WINDOW_LIST_BUDGET_MS = 2000;

/** How many thumbnails are in each row of the grid. */
export const WINDOW_COLUMNS = 3;

/** How large a window's thumbnail is made, at most, either way. */
export const WINDOW_THUMBNAIL_PX = 320;

/** The longest title kept. */
const MAX_TITLE = 300;

/** One window as the native part read it. Other apps named every word of
 *  it, so nothing is trusted. */
export interface RawWindow {
  /** The system's number for it. */
  id?: unknown;
  pid?: unknown;
  /** Its app's name and bundle id. */
  app?: unknown;
  bundleId?: unknown;
  /** Whether its app is one with a Dock icon. */
  regular?: unknown;
  /** Its layer: 0 is that of ordinary windows; menus, the menu bar, the
   *  Dock and the desktop are on others. */
  layer?: unknown;
  /** Where it is, in points from the main display's top left. */
  x?: unknown;
  y?: unknown;
  width?: unknown;
  height?: unknown;
  /** How opaque it is: 0 is unseen. */
  alpha?: unknown;
  /** Whether it is on the Space shown now, and not minimised or hidden. */
  onScreen?: unknown;
  title?: unknown;
  minimised?: unknown;
  /** Whether its app is hidden (⌘H). */
  hidden?: unknown;
  resizable?: unknown;
  fullScreen?: unknown;
}

/** A window as it is listed. */
export interface ListedWindow {
  id: number;
  pid: number;
  app: string;
  bundleId: string;
  /** Its own title; empty where the system doesn't say. */
  title: string;
  frame: Rect;
  onScreen: boolean;
  minimised: boolean;
  hidden: boolean;
  resizable: boolean;
  fullScreen: boolean;
}

/** Whose windows are never listed: Offlane's own, by its app's bundle id
 *  and the core's own process. */
export interface OwnWindows {
  bundleIds: readonly string[];
  pids: readonly number[];
}

/** A name made safe to show: no control characters, one line, and not too
 *  long. */
function textOf(value: unknown, max = MAX_TITLE): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{C}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * The windows a person can switch to, from what the native part listed, in
 * its order (front to back for those on screen). Left out: anything not on
 * the ordinary windows' layer (menus, the menu bar, the Dock, the
 * desktop), Offlane's own, windows of apps with no Dock icon, unseen and
 * tiny ones, and those off screen that are neither minimised, hidden nor
 * named, which are an app's windows kept for later rather than open. Each
 * window once.
 */
export function readWindows(raw: unknown, own: OwnWindows): ListedWindow[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const windows: ListedWindow[] = [];
  for (const one of raw as unknown[]) {
    if (windows.length === MAX_WINDOWS) break;
    if (!one || typeof one !== 'object') continue;
    const read = one as RawWindow;
    const { id, pid } = read;
    if (!isCount(id) || !isCount(pid) || seen.has(id)) continue;
    if (read.layer !== 0 || read.regular === false) continue;
    const bundleId = textOf(read.bundleId, 255);
    if (own.pids.includes(pid) || own.bundleIds.includes(bundleId)) continue;
    const frame = readRect(read);
    if (!frame) continue;
    if (frame.width < MIN_WINDOW_SIDE || frame.height < MIN_WINDOW_SIDE) {
      continue;
    }
    if (typeof read.alpha === 'number' && !(read.alpha > 0)) continue;
    const onScreen = read.onScreen === true;
    const minimised = read.minimised === true;
    const hidden = read.hidden === true;
    const title = textOf(read.title);
    if (!onScreen && !minimised && !hidden && !title) continue;
    seen.add(id);
    windows.push({
      id,
      pid,
      app: textOf(read.app, 100) || 'An app',
      bundleId,
      title,
      frame,
      onScreen,
      minimised,
      hidden,
      resizable: read.resizable !== false,
      fullScreen: read.fullScreen === true,
    });
  }
  return windows;
}

// ---- The order of use

/**
 * The windows by when they were last used, most lately first, from what
 * was remembered and the windows on screen now, which the system lists
 * front to back: those are the ones used most lately, in that order. A
 * window not on screen now (on another Space, minimised) keeps its place
 * among the rest. At most MAX_REMEMBERED.
 */
export function recentOrder(
  remembered: readonly number[],
  frontToBack: readonly number[],
): number[] {
  const order = [...new Set(frontToBack)];
  const front = new Set(order);
  for (const id of remembered) if (!front.has(id)) order.push(id);
  return order.slice(0, MAX_REMEMBERED);
}

/** The order after a window was switched to from the list: it is first. */
export const usedNow = (remembered: readonly number[], id: number): number[] =>
  [id, ...remembered.filter((one) => one !== id)].slice(0, MAX_REMEMBERED);

/**
 * The windows in the order they are listed with nothing typed: by last use,
 * those never seen used after, in the system's order. The window in front
 * as the launcher opened, the one the person is in, goes second, so that
 * the first row, and ↵, is the window they were in before it.
 */
export function orderWindows(
  windows: readonly ListedWindow[],
  recent: readonly number[],
  frontId: number | null,
): ListedWindow[] {
  const place = new Map(recent.map((id, at) => [id, at]));
  const ordered = windows
    .map((window, at) => ({ window, at }))
    .sort((a, b) => {
      const pa = place.get(a.window.id) ?? Infinity;
      const pb = place.get(b.window.id) ?? Infinity;
      return pa - pb || a.at - b.at;
    })
    .map(({ window }) => window);
  if (frontId !== null && ordered.length > 1 && ordered[0].id === frontId) {
    [ordered[0], ordered[1]] = [ordered[1], ordered[0]];
  }
  return ordered;
}

/** The first of the windows the system lists that is on screen: the one in
 *  front, if any. */
export const frontWindow = (windows: readonly ListedWindow[]): number | null =>
  windows.find((window) => window.onScreen)?.id ?? null;

// ---- Searching

/** What a window is called in its row: its own title, or its app's name
 *  where it has none. */
export const windowName = (window: ListedWindow): string =>
  window.title || window.app;

const wordsOf = (text: string) =>
  normalize(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The windows that match what is typed, best first, by their title and
 * their app's name; for matches as good, in the order given. With nothing
 * typed, all of them as given.
 */
export function rankWindows(
  windows: readonly ListedWindow[],
  query: string,
  strictness: Strictness = 'default',
): ListedWindow[] {
  if (!query.trim()) return [...windows];
  const typed = wordsOf(query);
  return windows
    .map((window, at) => {
      let score = matchQuality(
        query,
        { title: windowName(window), keywords: [window.app] },
        strictness,
      );
      // "safari docs": the app's name and a word of the title.
      if (score < MIN_MATCH && typed.length > 1) {
        const words = [...wordsOf(window.app), ...wordsOf(window.title)];
        if (typed.every((word) => words.some((one) => one.startsWith(word)))) {
          score = MIN_MATCH;
        }
      }
      return { window, at, score };
    })
    .filter(({ score }) => score >= MIN_MATCH)
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map(({ window }) => window);
}

// ---- Rows

const WINDOW_ID = /^window:([a-z0-9-]{1,40})$/;

/** The row that asks for Accessibility, without which no window is raised,
 *  closed or moved. */
export const WINDOW_ALLOW_ACCESSIBILITY_ID = 'window:allow-accessibility';

/** The row that says what Screen Recording adds, and asks for it. */
export const WINDOW_ALLOW_SCREEN_ID = 'window:allow-screen-recording';

/** A row's id, by the number main gave it this show. */
export const windowItemId = (n: number) => `window:${n}`;

/** What a Window List row's id names, or null for one that isn't. */
export function windowIdOf(itemId: unknown): string | null {
  if (typeof itemId !== 'string') return null;
  return WINDOW_ID.exec(itemId)?.[1] ?? null;
}

/** What can be done to a window's row, ↵ first. */
export const WINDOW_ACTIONS = [
  'switch-to-window',
  'close-window',
  'minimise-window',
  'move-window-to-display',
  'lay-out-window',
] as const satisfies readonly ActionId[];

/** Every action a row of Window List may have, as the ⌘K panel checks
 *  them: a window's, those of the rows that ask for a permission, and
 *  those of the rows of the lists of displays and layouts. */
export const WINDOW_LIST_ACTIONS = [
  ...WINDOW_ACTIONS,
  'allow-accessibility',
  'allow-screen-recording',
  'move-window-here',
  'use-window-layout',
] as const satisfies readonly ActionId[];

/** What is said under a window's name: its app, and where the window is
 *  when it isn't on screen. */
export function windowWhere(window: ListedWindow): string {
  const state = window.minimised
    ? 'Minimised'
    : window.hidden
      ? 'Hidden'
      : !window.onScreen
        ? 'On another Space'
        : window.fullScreen
          ? 'Full Screen'
          : '';
  return state ? `${window.app} · ${state}` : window.app;
}

/** A window's row in the list, with its app's icon where the launcher
 *  knows the app. */
export function windowRow(
  id: string,
  window: ListedWindow,
  iconKey?: string,
): LauncherItem {
  return {
    id,
    source: 'window',
    title: windowName(window),
    subtitle: windowWhere(window),
    keywords: [window.app],
    ...(iconKey && { icon: { type: 'cached' as const, key: iconKey } }),
    actions: [...WINDOW_ACTIONS],
  };
}

/** The row that asks for Accessibility. */
export const allowAccessibilityRow = (): LauncherItem => ({
  id: WINDOW_ALLOW_ACCESSIBILITY_ID,
  source: 'window',
  title: 'Allow Accessibility',
  subtitle: 'Window List switches to, closes and moves windows with it',
  actions: ['allow-accessibility'],
});

/** The row that says what Screen Recording adds: pictures of the windows,
 *  and the titles of those on other Spaces. */
export const allowScreenRow = (): LauncherItem => ({
  id: WINDOW_ALLOW_SCREEN_ID,
  source: 'window',
  title: 'Show Pictures of Windows',
  subtitle:
    'Allow Screen Recording to see each window, and the names of those on other Spaces',
  actions: ['allow-screen-recording'],
});

/** Said in the place of the rows when there are none. */
export const NO_WINDOWS = 'No windows are open';

/** The most rows one answer holds: the rest are found by typing. */
export const MAX_WINDOW_ROWS = 300;

export interface WindowListShape {
  /** Whether Accessibility is allowed: without it the first row asks. */
  trusted: boolean;
  /** Whether Screen Recording is allowed: without it the last row says
   *  what it adds, while nothing is typed. */
  screen: boolean;
}

/**
 * The list's sections for what is typed: the windows found, and the rows
 * that ask for what is missing. `idOf` gives each window shown its row id,
 * and `iconOf` its app's icon key, if the launcher knows the app.
 */
export function windowSections(
  windows: readonly ListedWindow[],
  query: string,
  shape: WindowListShape,
  idOf: (window: ListedWindow) => string,
  iconOf: (window: ListedWindow) => string | undefined,
  strictness: Strictness = 'default',
): ViewSection[] {
  const sections: ViewSection[] = [];
  if (!shape.trusted) sections.push({ items: [allowAccessibilityRow()] });
  const found = rankWindows(windows, query, strictness).slice(
    0,
    MAX_WINDOW_ROWS,
  );
  sections.push({
    items: found.map((window) =>
      windowRow(idOf(window), window, iconOf(window)),
    ),
  });
  if (!shape.screen && !query.trim()) {
    sections.push({ items: [allowScreenRow()] });
  }
  return sections;
}

/** What the keys of the grid of thumbnails do: ↵ switches to the window;
 *  the rest are in ⌘K. */
export const WINDOW_GRID_KEYS: GridKey[] = [
  { keys: ['↵'], action: 'switch-to-window', label: 'Switch to Window' },
];

/** The thumbnail key of a window's cell: one handed out this show. */
const SHOT = /^window-shot:([0-9]{1,9})$/;
export const windowShotKey = (n: number) => `window-shot:${n}`;

/** The number in a thumbnail key, or null for a key that isn't one. */
export function windowShotOf(key: unknown): number | null {
  if (typeof key !== 'string') return null;
  const found = SHOT.exec(key);
  return found ? Number(found[1]) : null;
}

/** The picture key of a window in Window Cycler's overlay: kept apart from
 *  the grid's, as the overlay shows while the panel is hidden, and the
 *  grid's go as it hides. */
const CYCLER_SHOT = /^window-cycler:([0-9]{1,9})$/;
export const cyclerShotKey = (n: number) => `window-cycler:${n}`;

/** The number in a cycler picture key, or null for a key that isn't one. */
export function cyclerShotOf(key: unknown): number | null {
  if (typeof key !== 'string') return null;
  const found = CYCLER_SHOT.exec(key);
  return found ? Number(found[1]) : null;
}

/**
 * The grid's sections for what is typed: one cell for each window found,
 * with its thumbnail asked for by `shotOf`. Only shown when Screen Recording
 * and Accessibility are both allowed.
 */
export function windowCells(
  windows: readonly ListedWindow[],
  query: string,
  idOf: (window: ListedWindow) => string,
  shotOf: (window: ListedWindow) => string,
  strictness: Strictness = 'default',
): GridSection[] {
  const found = rankWindows(windows, query, strictness).slice(
    0,
    MAX_WINDOW_ROWS,
  );
  return [
    {
      cells: found.map((window) => ({
        id: idOf(window),
        title: `${windowName(window)} — ${windowWhere(window)}`,
        icon: { type: 'cached' as const, key: shotOf(window) },
      })),
    },
  ];
}

// ---- Moving a window

/** A window as Window Layouts' sums take it. */
export const layoutWindowOf = (window: ListedWindow): LayoutWindow => ({
  pid: window.pid,
  frame: window.frame,
  resizable: window.resizable,
  fullScreen: window.fullScreen,
});

/** A display's name in the list of them: by its place from the left, its
 *  size, and whether it is the main one (where the menu bar is first). */
export function displayName(
  display: Display,
  displays: readonly Display[],
): string {
  const place = displayOrder(displays).findIndex(
    (one) => one.id === display.id,
  );
  const size = `${Math.round(display.frame.width)} × ${Math.round(display.frame.height)}`;
  const main = display.frame.x === 0 && display.frame.y === 0 ? ', Main' : '';
  return `Display ${place + 1} (${size}${main})`;
}

/** The displays a window can be moved to: every one but the one it is on,
 *  left to right. */
export function otherDisplays(
  window: ListedWindow,
  displays: readonly Display[],
): Display[] {
  const on = displayOf(window.frame, displays);
  return displayOrder(displays).filter((display) => display.id !== on?.id);
}

/**
 * Where a window goes on another display: the same part of it as it has of
 * the one it is on now, inside the part free of the menu bar and the Dock.
 * Null where the display isn't connected, or the window isn't on one.
 */
export function frameOnDisplay(
  window: ListedWindow,
  displays: readonly Display[],
  displayId: number,
): Rect | null {
  const from = displayOf(window.frame, displays);
  const to = displays.find((display) => display.id === displayId);
  if (!from || !to) return null;
  return clampTo(carried(window.frame, from.visible, to.visible), to.visible);
}
