// SPDX-License-Identifier: GPL-3.0-or-later
// The Top-Edge Tray: files dragged to the top centre of a display (the notch,
// or the same place on a display without one) are kept in a tray, to be
// dragged out later, sent by AirDrop or opened in one of Offlane's tools.
// The tray keeps where each file is, never a copy, until the person clears
// it, and finds a file again once it has been moved or renamed.
//
// Only the rules are here: where the place to drop on is on each display,
// what the tray keeps and how it is read back, how a file is found again,
// and what a face is told. The core keeps the tray, reads the disk and asks
// macOS; a face draws the tray and carries out what it is asked. No
// Electron, Node or React imports, so every face and the unit tests load it.
import type { FileKind } from '../fileKinds';
import { kindOf } from './held';

export const EDGE_TRAY_COMMAND = {
  id: 'command:edge-tray',
  title: 'Top-Edge Tray',
  keywords: ['shelf', 'notch', 'drop', 'files', 'holding', 'airdrop'],
} as const;

export const CLEAR_EDGE_TRAY_COMMAND = {
  id: 'command:clear-edge-tray',
  title: 'Clear Top-Edge Tray',
  keywords: ['shelf', 'notch', 'empty', 'remove', 'files'],
  // What the tray held can't be found by it again once it is cleared.
  confirm: true,
} as const;

export const EDGE_TRAY_COMMANDS = [
  EDGE_TRAY_COMMAND,
  CLEAR_EDGE_TRAY_COMMAND,
] as const;

// ---- Where the tray opens

/** A place on screen, in points from the top left of the main display. */
export interface TrayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A display as the tray needs it: where it is, how tall its menu bar is,
 *  and where its notch is, if it has one. */
export interface TrayDisplay {
  /** macOS's number for the display. */
  id: number;
  frame: TrayRect;
  /** The menu bar's height, in points; 0 while it hides itself. */
  menuBar: number;
  /** The notch, from the display's left edge: where it starts and ends,
   *  and how far down it reaches. Null for a display without one. */
  notch: { left: number; right: number; height: number } | null;
}

/** Where files are dropped to open the tray on one display, and where the
 *  tray then shows. */
export interface EdgeTrayZone {
  display: number;
  /** Where a drag held over opens the tray. */
  zone: TrayRect;
  /** Where the tray shows, under the menu bar, centred on the zone. */
  tray: TrayRect;
  /** Whether the zone is the notch's. */
  notch: boolean;
}

/** How wide the zone is on a display without a notch: about as wide as a
 *  notch, so the place is the same on every Mac. */
export const ZONE_WIDTH = 200;
/** How far past the notch, or the menu bar, the zone reaches each way and
 *  downwards: a drag needn't be exactly on it. */
export const ZONE_SLOP = 20;
/** How tall the zone is where the menu bar hides itself: the top edge
 *  alone would be too thin to find. */
const MIN_BAR = 24;
/** The tray's own size. */
export const TRAY_WIDTH = 360;
export const TRAY_HEIGHT = 160;

/** The most displays taken, and the largest and furthest a display may be:
 *  more than any arrangement of displays reaches. */
const MAX_DISPLAYS = 16;
const MAX_SIDE = 16_384;
const MAX_FAR = 100_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function rectOf(value: unknown): TrayRect | null {
  if (!isRecord(value)) return null;
  const { x, y, width, height } = value;
  if (!isNumber(x) || !isNumber(y) || !isNumber(width) || !isNumber(height)) {
    return null;
  }
  if (Math.abs(x) > MAX_FAR || Math.abs(y) > MAX_FAR) return null;
  if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) {
    return null;
  }
  return { x, y, width, height };
}

/** A notch, if `value` is one inside a display `width` wide: a start
 *  before its end, both on the display, and a height less than the
 *  display's own. */
function notchOf(value: unknown, frame: TrayRect): TrayDisplay['notch'] | null {
  if (!isRecord(value)) return null;
  const { left, right, height } = value;
  if (!isNumber(left) || !isNumber(right) || !isNumber(height)) return null;
  if (left <= 0 || right <= left || right >= frame.width) return null;
  if (height <= 0 || height >= frame.height / 2) return null;
  return { left, right, height };
}

/**
 * The displays, as the native part tells them, which is checked as it is
 * read: each with a frame of sane size, a menu bar no taller than a
 * quarter of it, and a notch only where one fits. One that isn't is left
 * out, and so is a second with the same number. Never throws.
 */
export function readTrayDisplays(value: unknown): TrayDisplay[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<number>();
  const read: TrayDisplay[] = [];
  for (const one of (value as unknown[]).slice(0, MAX_DISPLAYS)) {
    if (!isRecord(one)) continue;
    const { id, menuBar, notch } = one;
    const frame = rectOf(one.frame);
    if (!Number.isSafeInteger(id) || (id as number) < 0 || !frame) continue;
    if (seen.has(id as number)) continue;
    const bar =
      isNumber(menuBar) && menuBar >= 0 && menuBar <= frame.height / 4
        ? menuBar
        : 0;
    seen.add(id as number);
    read.push({
      id: id as number,
      frame,
      menuBar: bar,
      notch:
        notch === null || notch === undefined ? null : notchOf(notch, frame),
    });
  }
  return read;
}

/**
 * Where the tray opens on a display. With a notch, the zone is the notch
 * and a little either side and below it; without one, a stretch of the
 * menu bar of the notch's width at the centre of the top edge, and a
 * little below. The tray shows under it, as wide as TRAY_WIDTH, centred on
 * the zone and kept on the display.
 */
export function edgeTrayZone(display: TrayDisplay): EdgeTrayZone {
  const { frame, notch } = display;
  const bar = Math.max(display.menuBar, notch?.height ?? 0, MIN_BAR);
  const start = notch
    ? notch.left - ZONE_SLOP
    : (frame.width - Math.min(ZONE_WIDTH, frame.width)) / 2;
  const end = notch
    ? notch.right + ZONE_SLOP
    : start + Math.min(ZONE_WIDTH, frame.width);
  const left = Math.max(0, start);
  const right = Math.min(frame.width, end);
  const zone: TrayRect = {
    x: Math.round(frame.x + left),
    y: Math.round(frame.y),
    width: Math.round(right - left),
    height: Math.round(Math.min(bar + ZONE_SLOP, frame.height)),
  };
  const width = Math.min(TRAY_WIDTH, frame.width);
  const height = Math.min(TRAY_HEIGHT, Math.max(frame.height - bar, 1));
  const centre = frame.x + (left + right) / 2;
  const x = Math.min(
    Math.max(centre - width / 2, frame.x),
    frame.x + frame.width - width,
  );
  return {
    display: display.id,
    zone,
    tray: {
      x: Math.round(x),
      y: Math.round(frame.y + bar),
      width: Math.round(width),
      height: Math.round(height),
    },
    notch: notch !== null,
  };
}

/** The zones of these displays, in their order. */
export const edgeTrayZones = (
  displays: readonly TrayDisplay[],
): EdgeTrayZone[] => displays.map(edgeTrayZone);

/** The zone a point is in, if it is in one: its left and top edges are in
 *  it, its right and bottom ones are not, so a point is never in two. */
export function zoneAt(
  zones: readonly EdgeTrayZone[],
  point: { x: number; y: number },
): EdgeTrayZone | null {
  if (!isNumber(point.x) || !isNumber(point.y)) return null;
  return (
    zones.find(
      ({ zone }) =>
        point.x >= zone.x &&
        point.x < zone.x + zone.width &&
        point.y >= zone.y &&
        point.y < zone.y + zone.height,
    ) ?? null
  );
}

// ---- What the tray keeps

/** The tray's format, bumped with each change to it. */
export const EDGE_TRAY_VERSION = 1;

/** The most files the tray holds: more is a folder's work. */
export const MAX_TRAY_ITEMS = 100;
/** The longest path kept, and the longest bookmark: macOS's are a few
 *  hundred bytes to a few kilobytes. */
const MAX_PATH = 1024;
const MAX_BOOKMARK = 16_384;

/** An item's id: the core makes them, and they name nothing. */
const ITEM_ID = /^[A-Za-z0-9_-]{1,32}$/;
/** A number the disk gives a file, kept as decimal text, as it may be
 *  larger than a JavaScript number holds exactly. */
const DISK_NUMBER = /^\d{1,20}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Who a file is on its disk: the disk's number and the file's own, which
 *  stay the same as the file is moved or renamed on that disk. */
export interface FileIdentity {
  dev: string;
  ino: string;
}

/** A file the tray holds. */
export interface EdgeTrayItem extends FileIdentity {
  id: string;
  /** Where it was last found. */
  path: string;
  folder: boolean;
  /** When it was put in the tray (ms since 1970). */
  added: number;
  /** macOS's bookmark of it, base64, which follows it as it moves, even
   *  to another folder; absent where none could be made. */
  bookmark?: string;
}

/** Whether an item's id is one the core could have made. */
export const isTrayItemId = (value: unknown): value is string =>
  typeof value === 'string' && ITEM_ID.test(value);

/** Whether `value` is a path the tray may keep: a whole one, on one line,
 *  that goes nowhere through "..". */
export const isTrayPath = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 1 &&
  value.length <= MAX_PATH &&
  value.startsWith('/') &&
  !/[\p{Cc}]/u.test(value) &&
  !value.split('/').includes('..');

const isDiskNumber = (value: unknown): value is string =>
  typeof value === 'string' && DISK_NUMBER.test(value);

function readItem(value: unknown): EdgeTrayItem | null {
  if (!isRecord(value)) return null;
  const { id, path, folder, added, dev, ino, bookmark } = value;
  if (!isTrayItemId(id) || !isTrayPath(path)) return null;
  if (!isDiskNumber(dev) || !isDiskNumber(ino)) return null;
  if (!Number.isSafeInteger(added) || (added as number) < 0) return null;
  const marked =
    typeof bookmark === 'string' &&
    bookmark.length <= MAX_BOOKMARK &&
    BASE64.test(bookmark);
  return {
    id,
    path,
    folder: folder === true,
    added: added as number,
    dev,
    ino,
    ...(marked && { bookmark }),
  };
}

/** The tray as it was kept, made sound: each item whole, each id and each
 *  path once, and no more than MAX_TRAY_ITEMS. Empty if it isn't one.
 *  Never throws. */
export function readEdgeTray(value: unknown): EdgeTrayItem[] {
  if (!isRecord(value) || value.v !== EDGE_TRAY_VERSION) return [];
  if (!Array.isArray(value.items)) return [];
  return addToTray(
    [],
    (value.items as unknown[]).flatMap((one) => readItem(one) ?? []),
  ).items;
}

/** The tray as it is kept: JSON. */
export const writeEdgeTray = (items: readonly EdgeTrayItem[]): string =>
  JSON.stringify({ v: EDGE_TRAY_VERSION, items });

const sameFile = (a: FileIdentity, b: FileIdentity) =>
  a.dev === b.dev && a.ino === b.ino;

/**
 * The tray with these added after what it holds, in their order. A file
 * it holds already, by its path or by who it is on its disk, isn't added
 * twice; past MAX_TRAY_ITEMS the rest are left out, and `left` says how
 * many were.
 */
export function addToTray(
  items: readonly EdgeTrayItem[],
  adding: readonly EdgeTrayItem[],
): { items: EdgeTrayItem[]; added: number; left: number } {
  const kept = [...items];
  let added = 0;
  let left = 0;
  for (const item of adding) {
    const there = kept.some(
      (one) =>
        one.id === item.id || one.path === item.path || sameFile(one, item),
    );
    if (there) continue;
    if (kept.length >= MAX_TRAY_ITEMS) {
      left += 1;
      continue;
    }
    kept.push(item);
    added += 1;
  }
  return { items: kept, added, left };
}

/** The tray without the items of these ids. */
export const removeFromTray = (
  items: readonly EdgeTrayItem[],
  ids: readonly string[],
): EdgeTrayItem[] => items.filter(({ id }) => !ids.includes(id));

// ---- Finding a file again

/** A file as the disk was asked of it: where, who, and whether a folder. */
export interface FoundAt extends FileIdentity {
  path: string;
  folder: boolean;
}

/** What was found when an item was looked for. */
export interface Looked {
  /** What is at the item's path now; null if nothing is. */
  at: FoundAt | null;
  /** Where macOS's bookmark of it leads now; null without one, or if it
   *  leads nowhere. */
  followed: FoundAt | null;
  /** The file in the item's folder that is still the same file, renamed
   *  there; null if there is none, or it wasn't looked for. */
  renamed: FoundAt | null;
}

/** A kept file that can be found again: where it was last, who it is on
 *  its disk, and macOS's bookmark of it, if any. The tray's items are
 *  these, and so are a project's files. */
export interface SettleableFile extends FileIdentity {
  path: string;
  folder: boolean;
  bookmark?: string;
}

/** Whether an item needs looking for beyond its path: nothing is there,
 *  or something other than the file that was. */
export const needsSearch = (
  item: SettleableFile,
  at: FoundAt | null,
): boolean => at === null || !sameFile(item, at);

/**
 * The item as it is now, or null if it is gone. Still where it was: kept.
 * Moved, as its bookmark or its folder shows, the same file: kept, where
 * it is now. Its path holding another file (saved by an app that writes a
 * new file in place of the old), with nothing else found: kept, as that
 * file. Nothing anywhere: gone.
 */
export function settleItem<T extends SettleableFile>(
  item: T,
  { at, followed, renamed }: Looked,
): T | null {
  const moveTo = (found: FoundAt): T => ({
    ...item,
    path: found.path,
    folder: found.folder,
    dev: found.dev,
    ino: found.ino,
  });
  if (at && sameFile(item, at)) {
    return at.folder === item.folder ? item : moveTo(at);
  }
  if (followed && sameFile(item, followed)) return moveTo(followed);
  if (renamed && sameFile(item, renamed)) return moveTo(renamed);
  if (at) return moveTo(at);
  // macOS follows a file it was given a bookmark of further than its
  // number does: to another disk, say.
  if (followed) return moveTo(followed);
  return null;
}

/** The items settled, those gone left out, and each path kept once: two
 *  that came to be the same file are one. */
export function settleTray(
  items: readonly EdgeTrayItem[],
  settled: readonly (EdgeTrayItem | null)[],
): { items: EdgeTrayItem[]; changed: boolean } {
  const kept = addToTray(
    [],
    settled.flatMap((one) => one ?? []),
  ).items;
  const changed =
    kept.length !== items.length ||
    kept.some(
      (one, place) =>
        one.path !== items[place].path ||
        one.ino !== items[place].ino ||
        one.dev !== items[place].dev ||
        one.folder !== items[place].folder,
    );
  return { items: kept, changed };
}

// ---- What a face is told

/** An item as a face shows it: by name, never by its path. */
export interface EdgeTrayEntry {
  id: string;
  name: string;
  kind: FileKind;
  folder: boolean;
  added: number;
}

/** The tray as a face draws it, told on `launcher:edge-tray` as it
 *  changes. */
export interface EdgeTrayState {
  /** In the order they were added. */
  items: EdgeTrayEntry[];
  /** Whether it holds as many as it may. */
  full: boolean;
}

/** A path's last part: "/Users/a/Report.pdf" is "Report.pdf". */
export const nameOf = (where: string): string =>
  where.replace(/\/+$/, '').split('/').pop() || where;

/** The tray as a face is told it. */
export const trayState = (items: readonly EdgeTrayItem[]): EdgeTrayState => ({
  items: items.map(({ id, path, folder, added }) => {
    const name = nameOf(path);
    return { id, name, kind: folder ? 'file' : kindOf(name), folder, added };
  }),
  full: items.length >= MAX_TRAY_ITEMS,
});

/** What can be done with the tray's files, or some of them. */
export const TRAY_ACTIONS = [
  /** Dragged out of the tray, to wherever the person drops them. */
  'drag',
  /** Sent by AirDrop: macOS asks to whom. */
  'airdrop',
  /** Held in the launcher, which shows with the tools for them. */
  'tool',
  /** Shown in Finder. */
  'reveal',
  /** Opened, each in its own app. */
  'open',
  /** Run through one of the person's recipes, named with it. */
  'recipe',
] as const;

export type TrayAction = (typeof TRAY_ACTIONS)[number];

export const isTrayAction = (value: unknown): value is TrayAction =>
  (TRAY_ACTIONS as readonly unknown[]).includes(value);

/** The items of these ids, in the tray's order; all of them without ids.
 *  An id it doesn't hold is left out. */
export const chosenItems = (
  items: readonly EdgeTrayItem[],
  ids?: readonly string[],
): EdgeTrayItem[] =>
  ids === undefined ? [...items] : items.filter(({ id }) => ids.includes(id));

/** What is said once files are put in the tray, if anything is. */
export function addedNote(added: number, left: number): string | null {
  if (left > 0) {
    return `The tray holds at most ${MAX_TRAY_ITEMS} files`;
  }
  if (added === 0) return null;
  return added === 1 ? 'Added 1 file' : `Added ${added} files`;
}
