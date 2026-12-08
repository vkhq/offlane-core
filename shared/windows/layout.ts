// SPDX-License-Identifier: GPL-3.0-or-later
// Where a window goes for each Window Layouts command: halves, thirds,
// quarters, sixths and the rest, worked out on the part of a display that
// is free of the menu bar, the notch and the Dock. Only the sums are here:
// the core's native part reads the window and the displays and moves the
// window. Everything is in points from the main display's top left, with y
// growing downwards, as macOS places windows for other apps. No Electron,
// Node or React imports, so the pages, the core and the unit tests all
// load it.

/** A rectangle, in points from the main display's top left. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One display: all of it, and the part windows are laid out in. */
export interface Display {
  /** macOS's own number for it. */
  id: number;
  frame: Rect;
  /** The frame without the menu bar (taller beside a notch) and the Dock. */
  visible: Rect;
}

/** The window a command moves, as the native part read it. */
export interface LayoutWindow {
  /** The app it belongs to. */
  pid: number;
  frame: Rect;
  /** Whether its size can be changed: one that can't is only moved. */
  resizable: boolean;
  /** Whether it fills a Space of its own, where it can't be moved. */
  fullScreen: boolean;
}

/** A cell of a display cut into columns and rows: where it starts, how
 *  many it spans, and how many there are. */
type Cell = readonly [
  column: number,
  row: number,
  columns: number,
  rows: number,
  ofColumns: number,
  ofRows: number,
];

/** The commands that put a window in a fixed part of its display. */
const CELLS = {
  'left-half': [0, 0, 1, 1, 2, 1],
  'right-half': [1, 0, 1, 1, 2, 1],
  'top-half': [0, 0, 1, 1, 1, 2],
  'bottom-half': [0, 1, 1, 1, 1, 2],
  'centre-half': [1, 0, 2, 1, 4, 1],
  'left-third': [0, 0, 1, 1, 3, 1],
  'centre-third': [1, 0, 1, 1, 3, 1],
  'right-third': [2, 0, 1, 1, 3, 1],
  'left-two-thirds': [0, 0, 2, 1, 3, 1],
  'right-two-thirds': [1, 0, 2, 1, 3, 1],
  'top-third': [0, 0, 1, 1, 1, 3],
  'middle-third': [0, 1, 1, 1, 1, 3],
  'bottom-third': [0, 2, 1, 1, 1, 3],
  'top-two-thirds': [0, 0, 1, 2, 1, 3],
  'bottom-two-thirds': [0, 1, 1, 2, 1, 3],
  'top-left-quarter': [0, 0, 1, 1, 2, 2],
  'top-right-quarter': [1, 0, 1, 1, 2, 2],
  'bottom-left-quarter': [0, 1, 1, 1, 2, 2],
  'bottom-right-quarter': [1, 1, 1, 1, 2, 2],
  'first-fourth': [0, 0, 1, 1, 4, 1],
  'second-fourth': [1, 0, 1, 1, 4, 1],
  'third-fourth': [2, 0, 1, 1, 4, 1],
  'last-fourth': [3, 0, 1, 1, 4, 1],
  'left-three-fourths': [0, 0, 3, 1, 4, 1],
  'right-three-fourths': [1, 0, 3, 1, 4, 1],
  'top-left-sixth': [0, 0, 1, 1, 3, 2],
  'top-centre-sixth': [1, 0, 1, 1, 3, 2],
  'top-right-sixth': [2, 0, 1, 1, 3, 2],
  'bottom-left-sixth': [0, 1, 1, 1, 3, 2],
  'bottom-centre-sixth': [1, 1, 1, 1, 3, 2],
  'bottom-right-sixth': [2, 1, 1, 1, 3, 2],
  fill: [0, 0, 1, 1, 1, 1],
} as const satisfies Record<string, Cell>;

type CellCommand = keyof typeof CELLS;

/** The commands that go by the window as it is now. */
const OTHERS = [
  'centre',
  'reasonable-size',
  'fill-height',
  'fill-width',
  'smaller',
  'larger',
  'next-display',
  'previous-display',
] as const;

export type LayoutCommand = CellCommand | (typeof OTHERS)[number];

/** Every command, the fixed parts first. */
export const LAYOUT_COMMANDS: readonly LayoutCommand[] = [
  ...(Object.keys(CELLS) as CellCommand[]),
  ...OTHERS,
];

/** What a half becomes when it is asked for again, and again: two thirds
 *  at the same edge, then one third, then the half once more. */
const CYCLES: Partial<Record<LayoutCommand, readonly Cell[]>> = {
  'left-half': [CELLS['left-half'], [0, 0, 2, 1, 3, 1], [0, 0, 1, 1, 3, 1]],
  'right-half': [CELLS['right-half'], [1, 0, 2, 1, 3, 1], [2, 0, 1, 1, 3, 1]],
  'top-half': [CELLS['top-half'], [0, 0, 1, 2, 1, 3], [0, 0, 1, 1, 1, 3]],
  'bottom-half': [CELLS['bottom-half'], [0, 1, 1, 2, 1, 3], [0, 2, 1, 1, 1, 3]],
};

/** How many sizes a command goes through when repeated: 1 for most. */
export const cycleLength = (command: LayoutCommand): number =>
  CYCLES[command]?.length ?? 1;

const isCell = (command: LayoutCommand): command is CellCommand =>
  command in CELLS;

/**
 * A cell of an area. Each edge is rounded on its own, so cells side by
 * side meet exactly, with no gap and no overlap, whatever the area's size.
 */
function cellOf(
  area: Rect,
  [column, row, columns, rows, ofColumns, ofRows]: Cell,
): Rect {
  const left = Math.round(area.x + (area.width * column) / ofColumns);
  const right = Math.round(
    area.x + (area.width * (column + columns)) / ofColumns,
  );
  const top = Math.round(area.y + (area.height * row) / ofRows);
  const bottom = Math.round(area.y + (area.height * (row + rows)) / ofRows);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** A rectangle made to fit inside an area: no larger, and wholly within. */
export function clampTo(rect: Rect, area: Rect): Rect {
  const width = Math.min(rect.width, area.width);
  const height = Math.min(rect.height, area.height);
  return {
    x: Math.min(Math.max(rect.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(rect.y, area.y), area.y + area.height - height),
    width,
    height,
  };
}

/** A size in the middle of an area, and within it. */
function centred(width: number, height: number, area: Rect): Rect {
  return clampTo(
    {
      x: area.x + Math.round((area.width - width) / 2),
      y: area.y + Math.round((area.height - height) / 2),
      width,
      height,
    },
    area,
  );
}

const overlap = (a: Rect, b: Rect): number =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

const middle = ({ x, y, width, height }: Rect) => ({
  x: x + width / 2,
  y: y + height / 2,
});

/**
 * The display a window is on: the one most of it is on, or, for a window
 * that is off every display, the nearest. Null only with no displays.
 */
export function displayOf(
  frame: Rect,
  displays: readonly Display[],
): Display | null {
  let best: Display | null = null;
  let most = 0;
  for (const display of displays) {
    const shared = overlap(frame, display.frame);
    if (shared > most) {
      most = shared;
      best = display;
    }
  }
  if (best) return best;
  const at = middle(frame);
  let nearest = Infinity;
  for (const display of displays) {
    const to = middle(display.frame);
    const distance = Math.hypot(to.x - at.x, to.y - at.y);
    if (distance < nearest) {
      nearest = distance;
      best = display;
    }
  }
  return best;
}

/** The displays in the order next and previous go through them: left to
 *  right, and top to bottom where one is above another. */
export function displayOrder(displays: readonly Display[]): Display[] {
  return [...displays].sort(
    (a, b) => a.frame.x - b.frame.x || a.frame.y - b.frame.y || a.id - b.id,
  );
}

/** A window's place on one display, as the same part of another. */
function carried(frame: Rect, from: Rect, to: Rect): Rect {
  const left = to.x + ((frame.x - from.x) * to.width) / from.width;
  const top = to.y + ((frame.y - from.y) * to.height) / from.height;
  return clampTo(
    {
      x: Math.round(left),
      y: Math.round(top),
      width: Math.round((frame.width * to.width) / from.width),
      height: Math.round((frame.height * to.height) / from.height),
    },
    to,
  );
}

/** The smallest a window is made by Make Smaller, as a part of its
 *  display, and how much one step changes it by. */
const SMALLEST = 1 / 4;
const STEP = 1 / 10;

/** A window grown or shrunk by a step about its middle, and kept within
 *  its display. Smaller never grows one that is small already. */
function resized(frame: Rect, area: Rect, by: 1 | -1): Rect {
  const size = (now: number, of: number) => {
    const next = now + by * Math.round(of * STEP);
    return by > 0
      ? Math.min(of, next)
      : Math.max(Math.min(now, Math.round(of * SMALLEST)), next);
  };
  const width = size(frame.width, area.width);
  const height = size(frame.height, area.height);
  return clampTo(
    {
      x: frame.x - Math.round((width - frame.width) / 2),
      y: frame.y - Math.round((height - frame.height) / 2),
      width,
      height,
    },
    area,
  );
}

/** A size to read and write in: most of the display, but no smaller than
 *  a page needs where the display has the room. */
function reasonable(area: Rect): Rect {
  const width = Math.min(
    area.width,
    Math.max(Math.round(area.width * 0.6), 1024),
  );
  const height = Math.min(
    area.height,
    Math.max(Math.round(area.height * 0.7), 640),
  );
  return centred(width, height, area);
}

/** Why a command can't be done: there is no display to lay out on, or no
 *  other display to move to. */
export type CantLayout = 'no-display' | 'one-display';

export type LayoutResult =
  | { frame: Rect; display: Display }
  | { cant: CantLayout };

/**
 * Where a command puts a window. `step` is how many times in a row the
 * command has been asked for on this window before now (see nextStep): a
 * half asked for again is two thirds, then a third. A window whose size
 * can't be changed keeps it, and goes to the middle of where it would
 * have been. The answer is always within the display's visible part.
 */
export function layoutFrame(
  command: LayoutCommand,
  window: Pick<LayoutWindow, 'frame' | 'resizable'>,
  displays: readonly Display[],
  step = 0,
): LayoutResult {
  const from = displayOf(window.frame, displays);
  if (!from) return { cant: 'no-display' };
  let display = from;
  let frame: Rect;
  if (command === 'next-display' || command === 'previous-display') {
    const order = displayOrder(displays);
    if (order.length < 2) return { cant: 'one-display' };
    const at = order.indexOf(from);
    const to = command === 'next-display' ? at + 1 : at - 1;
    display = order[(to + order.length) % order.length];
    frame = carried(window.frame, from.visible, display.visible);
  } else {
    frame = targetOn(command, window.frame, from.visible, step);
  }
  if (!window.resizable) {
    const { width, height } = window.frame;
    const at = middle(frame);
    frame = clampTo(
      {
        x: Math.round(at.x - width / 2),
        y: Math.round(at.y - height / 2),
        width,
        height,
      },
      display.visible,
    );
  }
  return { frame, display };
}

/** Where a command that stays on its display puts a window there. */
function targetOn(
  command: Exclude<LayoutCommand, 'next-display' | 'previous-display'>,
  frame: Rect,
  area: Rect,
  step: number,
): Rect {
  const cycle = CYCLES[command];
  if (cycle) return cellOf(area, cycle[step % cycle.length]);
  if (isCell(command)) return cellOf(area, CELLS[command]);
  switch (command) {
    case 'centre':
      return centred(frame.width, frame.height, area);
    case 'reasonable-size':
      return reasonable(area);
    case 'fill-height':
      return clampTo({ ...frame, y: area.y, height: area.height }, area);
    case 'fill-width':
      return clampTo({ ...frame, x: area.x, width: area.width }, area);
    case 'smaller':
      return resized(frame, area, -1);
    case 'larger':
      return resized(frame, area, 1);
    default: {
      const unhandled: never = command;
      throw new Error(`Unhandled layout ${String(unhandled)}`);
    }
  }
}

/** How far apart two frames may be and still be the same: apps round what
 *  they are given. */
const SAME = 2;

export const sameFrame = (a: Rect, b: Rect): boolean =>
  Math.abs(a.x - b.x) <= SAME &&
  Math.abs(a.y - b.y) <= SAME &&
  Math.abs(a.width - b.width) <= SAME &&
  Math.abs(a.height - b.height) <= SAME;

/** The last command done: on which app's window, and where the window was
 *  left, as the app reported it afterwards. */
export interface LastLayout {
  pid: number;
  command: LayoutCommand;
  step: number;
  frame: Rect;
}

/**
 * The step a command is at now: one on from the last if this is the same
 * command on the same window, still where that left it, and 0 otherwise.
 * It goes by where the app really left the window, not by where it was
 * asked to go, so an app that only takes some sizes still cycles.
 */
export function nextStep(
  last: LastLayout | null,
  command: LayoutCommand,
  window: Pick<LayoutWindow, 'pid' | 'frame'>,
): number {
  const length = cycleLength(command);
  if (
    length < 2 ||
    !last ||
    last.command !== command ||
    last.pid !== window.pid ||
    !sameFrame(last.frame, window.frame)
  ) {
    return 0;
  }
  return (last.step + 1) % length;
}

/**
 * Where to move a window that an app left hanging off the visible part of
 * its display, as one that refuses to be made narrow enough does: back
 * inside, at the size the app chose. Null if it is inside already.
 */
export function settled(actual: Rect, visible: Rect): Rect | null {
  const inside = clampTo(actual, visible);
  return inside.x === actual.x &&
    inside.y === actual.y &&
    inside.width === actual.width &&
    inside.height === actual.height
    ? null
    : inside;
}

// ---- What the native part said, which is checked before it is used

/** The largest coordinate taken: far past any arrangement of displays. */
const FAR = 1_000_000;

const isPlace = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= FAR;

/** A rectangle with a size, or null. */
export function readRect(value: unknown): Rect | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y, width, height } = value as Record<string, unknown>;
  if (!isPlace(x) || !isPlace(y) || !isPlace(width) || !isPlace(height)) {
    return null;
  }
  return width >= 1 && height >= 1 ? { x, y, width, height } : null;
}

/** The most displays read: more than any Mac drives. */
const MAX_DISPLAYS = 16;

/** The displays the native part listed, each with a frame and a visible
 *  part inside it, once. Anything misshapen is left out. */
export function readDisplays(listed: unknown): Display[] {
  if (!Array.isArray(listed)) return [];
  const seen = new Set<number>();
  const displays: Display[] = [];
  for (const one of listed as unknown[]) {
    if (displays.length === MAX_DISPLAYS) break;
    if (!one || typeof one !== 'object') continue;
    const { id, frame, visible } = one as Record<string, unknown>;
    const whole = readRect(frame);
    const free = readRect(visible);
    if (
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      seen.has(id) ||
      !whole ||
      !free
    ) {
      continue;
    }
    seen.add(id);
    displays.push({ id, frame: whole, visible: clampTo(free, whole) });
  }
  return displays;
}

/** The window the native part read, or null: there is none, or what it
 *  said isn't a window. */
export function readWindow(value: unknown): LayoutWindow | null {
  const frame = readRect(value);
  if (!frame) return null;
  const { pid, resizable, fullScreen } = value as Record<string, unknown>;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  return {
    pid,
    frame,
    resizable: resizable !== false,
    fullScreen: fullScreen === true,
  };
}
