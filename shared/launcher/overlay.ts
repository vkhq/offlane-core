// SPDX-License-Identifier: GPL-3.0-or-later
// The overlay: a small panel away from the launcher's own, for a note that
// shows for a moment (a HUD), the outline of a place on screen (a
// selection), or a short list to pick from. The launcher's service decides
// what one shows and where, and asks its screen for it on `launcher:screen`
// (`{ request: 'overlay', view }`, `{ request: 'overlayHide', id }`); the
// screen only puts it there, and never gives it the keys. A press on one
// whose clicks don't go through comes back as `launcher.overlayPressed`.
//
// A lock covers every display while the keyboard is locked, saying until
// when, with one button that ends it: pressing it comes back as
// `launcher.overlayPressed` with the button's id.
//
// A strip of windows is Window Cycler's: each open window, with a picture
// or its app's icon by a key the screen asks `launcher.icons` for, one of
// them selected. The keys that move the selection are watched by the core's
// input monitor, never by the overlay; a click on one picks it.
//
// A grid is the one that takes the keys and the pointer: cells drawn over
// a display for the person to cover. What is pressed on it, an arrow key,
// ↵, Esc or a drag, comes back as `launcher.overlayInput`, and the service
// shows it again as the selection changes.
//
// What an overlay may hold is checked here, as the screens check it, so the
// service never asks for one a screen would refuse, and a press is taken
// only as one the overlay could have had. No Electron, Node or React.
import { type GridSpan, isGridSide } from '../windows/grid';

/** What the service asks of its screen for overlays, and the method a
 *  screen tells it of a press by. */
export const OVERLAY_REQUESTS = {
  /** `{ request, view }`: shows an overlay, in place of any with its id. */
  show: 'overlay',
  /** `{ request, id }`: the overlay with that id goes. */
  hide: 'overlayHide',
  /** `{ id, itemId }`: an overlay was pressed, on a row of its list (by
   *  the row's id) or anywhere else (null). */
  pressed: 'launcher.overlayPressed',
  /** `{ id, input }`: a key or a drag on a grid (see GridInput). */
  input: 'launcher.overlayInput',
} as const;

/** A place on screen, in points from the top left of the main display. */
export interface OverlayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where an overlay goes: a named place on the display with the pointer,
 *  or a frame of its own. */
export type OverlayPlace =
  | { at: 'centre' | 'top' | 'bottom' | 'pointer' }
  | { frame: OverlayRect };

/** One row of an overlay's list. */
export interface OverlayItem {
  id: string;
  title: string;
  detail?: string;
}

/** One window in a strip of them: its name, what is said under it, and the
 *  key its picture or its app's icon is asked for by, if it has one. */
export interface OverlayWindow {
  id: string;
  title: string;
  detail?: string;
  image?: string;
}

/** What an overlay shows. */
export type OverlayContent =
  /** A note: what happened, and how far along it is (0 to 100). */
  | {
      kind: 'hud';
      title: string;
      detail?: string;
      tone?: 'plain' | 'done' | 'warning';
      progress?: number;
    }
  /** The outline of its frame: a selection, or where a window will go. */
  | { kind: 'frame' }
  /** Rows to pick from, one of them selected. */
  | { kind: 'list'; items: OverlayItem[]; selectedId?: string }
  /** Windows side by side, one of them selected; `pictures` says whether
   *  their images are pictures of the windows or their apps' icons. */
  | {
      kind: 'windows';
      items: OverlayWindow[];
      selectedId: string;
      pictures: boolean;
    }
  /** Its frame cut into columns and rows, the cells of `selected` shown
   *  as covered, with a line saying what it takes. It has the keys and the
   *  pointer while it shows. */
  | {
      kind: 'grid';
      columns: number;
      rows: number;
      selected: GridSpan;
      title: string;
    }
  /** Every display covered while the keyboard is locked: a title, a line
   *  saying what to do, when it ends by itself (ms since 1970, for a count
   *  down) and an Unlock button, which presses `LOCK_UNLOCK_ID`. */
  | { kind: 'lock'; title: string; detail?: string; until: number };

/** The id an overlay's Unlock button presses with. */
export const LOCK_UNLOCK_ID = 'unlock';

/** An overlay, as the service asks for it. */
export interface OverlayView {
  type: 'overlay';
  /** Which overlay it is: one with the same id takes this one's place. */
  id: string;
  place: OverlayPlace;
  content: OverlayContent;
  /** Clicks and the pointer go through it, to what is under it. */
  clickThrough: boolean;
  /** How long it stays; without it, until it is told to go. */
  ms?: number;
}

/** The most overlays shown at once; one more takes the oldest's place. */
export const MAX_OVERLAYS = 4;
/** The longest id, line of text and list taken. */
const MAX_ID = 64;
export const MAX_OVERLAY_LINE = 200;
/** The longest picture key: an app's icon key holds its bundle id. */
const MAX_IMAGE_KEY = 300;
export const MAX_OVERLAY_ITEMS = 50;
/** The least and most time one that goes by itself stays. */
export const MIN_OVERLAY_MS = 300;
export const MAX_OVERLAY_MS = 60_000;
/** The largest frame taken, each way, and the furthest from the main
 *  display's corner: more than any arrangement of displays reaches. */
const MAX_SIDE = 16_384;
const MAX_FAR = 100_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID;

const isCount = (value: unknown, most: number): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= most;

const isLine = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_OVERLAY_LINE;

/** An overlay's id, or a row's, if `value` is one. */
export const overlayIdOf = (value: unknown): string | null =>
  isId(value) ? value : null;

function rectOf(value: unknown): OverlayRect | null {
  if (!isRecord(value)) return null;
  const { x, y, width, height } = value;
  for (const side of [x, y, width, height]) {
    if (typeof side !== 'number' || !Number.isFinite(side)) return null;
  }
  const rect = value as unknown as OverlayRect;
  if (Math.abs(rect.x) > MAX_FAR || Math.abs(rect.y) > MAX_FAR) return null;
  if (rect.width < 1 || rect.width > MAX_SIDE) return null;
  if (rect.height < 1 || rect.height > MAX_SIDE) return null;
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function placeOf(value: unknown): OverlayPlace | null {
  if (!isRecord(value)) return null;
  if (value.frame !== undefined) {
    const frame = rectOf(value.frame);
    return frame && { frame };
  }
  const { at } = value;
  if (at === 'centre' || at === 'top' || at === 'bottom' || at === 'pointer') {
    return { at };
  }
  return null;
}

function hudOf(value: Record<string, unknown>): OverlayContent | null {
  const { title, detail, tone, progress } = value;
  if (!isLine(title) || title.length === 0) return null;
  if (detail !== undefined && !isLine(detail)) return null;
  if (
    tone !== undefined &&
    tone !== 'plain' &&
    tone !== 'done' &&
    tone !== 'warning'
  ) {
    return null;
  }
  if (
    progress !== undefined &&
    (typeof progress !== 'number' || !Number.isFinite(progress))
  ) {
    return null;
  }
  return {
    kind: 'hud',
    title,
    ...(detail !== undefined && { detail }),
    ...(tone !== undefined && { tone }),
    ...(progress !== undefined && {
      progress: Math.min(Math.max(progress, 0), 100),
    }),
  };
}

function listOf(value: Record<string, unknown>): OverlayContent | null {
  const { items, selectedId } = value;
  if (!Array.isArray(items) || items.length === 0) return null;
  if (items.length > MAX_OVERLAY_ITEMS) return null;
  const rows: OverlayItem[] = [];
  const seen = new Set<string>();
  for (const item of items as unknown[]) {
    if (!isRecord(item)) return null;
    const { id, title, detail } = item;
    if (!isId(id) || seen.has(id)) return null;
    if (!isLine(title) || title.length === 0) return null;
    if (detail !== undefined && !isLine(detail)) return null;
    seen.add(id);
    rows.push({ id, title, ...(detail !== undefined && { detail }) });
  }
  // A row that isn't listed can't be the selected one.
  if (selectedId !== undefined && !(isId(selectedId) && seen.has(selectedId))) {
    return null;
  }
  return {
    kind: 'list',
    items: rows,
    ...(selectedId !== undefined && { selectedId }),
  };
}

function windowsOf(value: Record<string, unknown>): OverlayContent | null {
  const { items, selectedId, pictures } = value;
  if (typeof pictures !== 'boolean') return null;
  if (!Array.isArray(items) || items.length === 0) return null;
  if (items.length > MAX_OVERLAY_ITEMS) return null;
  const windows: OverlayWindow[] = [];
  const seen = new Set<string>();
  for (const item of items as unknown[]) {
    if (!isRecord(item)) return null;
    const { id, title, detail, image } = item;
    if (!isId(id) || seen.has(id)) return null;
    if (!isLine(title) || title.length === 0) return null;
    if (detail !== undefined && !isLine(detail)) return null;
    if (
      image !== undefined &&
      (typeof image !== 'string' ||
        image.length === 0 ||
        image.length > MAX_IMAGE_KEY ||
        // A key, never a picture itself nor a line break.
        /\p{C}/u.test(image))
    ) {
      return null;
    }
    seen.add(id);
    windows.push({
      id,
      title,
      ...(detail !== undefined && { detail }),
      ...(image !== undefined && { image }),
    });
  }
  // There is always one selected, and it is one of those shown.
  if (!isId(selectedId) || !seen.has(selectedId)) return null;
  return { kind: 'windows', items: windows, selectedId, pictures };
}

function gridOf(value: Record<string, unknown>): OverlayContent | null {
  const { columns, rows, selected, title } = value;
  if (!isGridSide(columns) || !isGridSide(rows)) return null;
  if (!isLine(title) || title.length === 0) return null;
  if (!isRecord(selected)) return null;
  const span = {
    column: selected.column,
    row: selected.row,
    columns: selected.columns,
    rows: selected.rows,
  };
  // Every covered cell is on the grid, and at least one is.
  if (!isCount(span.column, columns - 1) || !isCount(span.row, rows - 1)) {
    return null;
  }
  if (!isCount(span.columns, columns - span.column) || span.columns < 1) {
    return null;
  }
  if (!isCount(span.rows, rows - span.row) || span.rows < 1) return null;
  return { kind: 'grid', columns, rows, selected: span as GridSpan, title };
}

function lockOf(value: Record<string, unknown>): OverlayContent | null {
  const { title, detail, until } = value;
  if (!isLine(title) || title.length === 0) return null;
  if (detail !== undefined && !isLine(detail)) return null;
  if (typeof until !== 'number' || !Number.isFinite(until) || until < 0) {
    return null;
  }
  return {
    kind: 'lock',
    title,
    ...(detail !== undefined && { detail }),
    until: Math.round(until),
  };
}

function contentOf(value: unknown): OverlayContent | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'frame':
      return { kind: 'frame' };
    case 'hud':
      return hudOf(value);
    case 'list':
      return listOf(value);
    case 'windows':
      return windowsOf(value);
    case 'grid':
      return gridOf(value);
    case 'lock':
      return lockOf(value);
    default:
      return null;
  }
}

/**
 * An overlay, if `data` is one a screen can show: every part of its own
 * kind and within bounds, and nothing kept that isn't named here. Null for
 * anything else, which is then not asked for at all.
 */
export function overlayOf(data: unknown): OverlayView | null {
  if (!isRecord(data) || data.type !== 'overlay') return null;
  const { id, clickThrough, ms } = data;
  if (!isId(id) || typeof clickThrough !== 'boolean') return null;
  const place = placeOf(data.place);
  const content = contentOf(data.content);
  if (!place || !content) return null;
  // An outline is of a frame: a named place gives it nothing to outline.
  if (content.kind === 'frame' && !('frame' in place)) return null;
  // A grid is drawn over a frame, takes the pointer, and stays until it is
  // done with: it can't go by itself while the person is still on it.
  if (
    content.kind === 'grid' &&
    (!('frame' in place) || clickThrough || ms !== undefined)
  ) {
    return null;
  }
  // A lock covers every display, so it is placed nowhere in particular; it
  // takes the pointer for its button, and stays until the lock ends.
  if (
    content.kind === 'lock' &&
    (!('at' in place) ||
      place.at !== 'centre' ||
      clickThrough ||
      ms !== undefined)
  ) {
    return null;
  }
  if (ms !== undefined && (typeof ms !== 'number' || !Number.isFinite(ms))) {
    return null;
  }
  return {
    type: 'overlay',
    id,
    place,
    content,
    clickThrough,
    ...(ms !== undefined && {
      ms: Math.round(Math.min(Math.max(ms, MIN_OVERLAY_MS), MAX_OVERLAY_MS)),
    }),
  };
}

/**
 * What a press on an overlay means, as a screen tells it, which is
 * untrusted: the id of a row it lists, or null for a press anywhere else.
 * Undefined for a press that can't have been: on one clicks go through, on
 * a row it doesn't list, on a grid, which says what was done on it as
 * input instead, or on a lock anywhere but its button.
 */
export function overlayPress(
  view: OverlayView,
  itemId: unknown,
): string | null | undefined {
  if (view.clickThrough || view.content.kind === 'grid') return undefined;
  if (view.content.kind === 'lock') {
    return itemId === LOCK_UNLOCK_ID ? LOCK_UNLOCK_ID : undefined;
  }
  if (itemId === null) return null;
  if (!isId(itemId)) return undefined;
  if (view.content.kind !== 'list' && view.content.kind !== 'windows') {
    return undefined;
  }
  const items: readonly { id: string }[] = view.content.items;
  return items.some((item) => item.id === itemId) ? itemId : undefined;
}
