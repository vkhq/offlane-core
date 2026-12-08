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

/** The space left between windows laid out side by side, and between them
 *  and the edges of the display, in points. */
export interface Gaps {
  between: number;
  edge: number;
}

export const NO_GAPS: Gaps = { between: 0, edge: 0 };

/** The widest gap taken: more would leave little of a small display. */
export const MAX_GAP = 64;

/** Whether something is a gap: a whole number of points, up to MAX_GAP. */
export const isGap = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= MAX_GAP;

/**
 * The part of a display windows are laid out in: its visible part, less
 * the gap at its edges. The gap is never more than a quarter of either
 * side, so even a tiny display keeps most of itself.
 */
export function layoutArea(visible: Rect, edge: number): Rect {
  const across = Math.min(edge, Math.floor(visible.width / 4));
  const down = Math.min(edge, Math.floor(visible.height / 4));
  return {
    x: visible.x + across,
    y: visible.y + down,
    width: visible.width - 2 * across,
    height: visible.height - 2 * down,
  };
}

/** A rectangle's four edges, and which of them meet another window's
 *  rather than the edge of the area. */
interface Edges {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Edges drawn in from those shared with another window: half the gap on
 * each side, the odd point to the one on the right or below, so that two
 * windows side by side are exactly `between` apart. One that would be left
 * with no width or height isn't drawn in.
 */
function spaced(
  { left, right, top, bottom }: Edges,
  inner: Record<keyof Edges, boolean>,
  between: number,
): Rect {
  const before = Math.floor(between / 2);
  const after = between - before;
  let x = left + (inner.left ? after : 0);
  let end = right - (inner.right ? before : 0);
  if (end - x < 1) [x, end] = [left, right];
  let y = top + (inner.top ? after : 0);
  let foot = bottom - (inner.bottom ? before : 0);
  if (foot - y < 1) [y, foot] = [top, bottom];
  return { x, y, width: end - x, height: foot - y };
}

/**
 * A cell of an area. Each edge is rounded on its own, so cells side by
 * side meet exactly, with no gap and no overlap, whatever the area's size;
 * then those edges are drawn apart by the gap between windows.
 */
function cellOf(
  area: Rect,
  [column, row, columns, rows, ofColumns, ofRows]: Cell,
  between = 0,
): Rect {
  const left = Math.round(area.x + (area.width * column) / ofColumns);
  const right = Math.round(
    area.x + (area.width * (column + columns)) / ofColumns,
  );
  const top = Math.round(area.y + (area.height * row) / ofRows);
  const bottom = Math.round(area.y + (area.height * (row + rows)) / ofRows);
  return spaced(
    { left, right, top, bottom },
    {
      left: column > 0,
      right: column + columns < ofColumns,
      top: row > 0,
      bottom: row + rows < ofRows,
    },
    between,
  );
}

/** A part of a display, each number a fraction of it from its top left:
 *  what a custom command puts a window in. */
export interface Part {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How near a fraction may be to an edge and still be at it: a third
 *  written as 0.333 is a third. */
const AT_EDGE = 0.002;

/** A part of an area, spaced from the windows beside it as a cell is. */
export function partOf(area: Rect, part: Part, between = 0): Rect {
  const left = Math.round(area.x + area.width * part.x);
  const right = Math.round(area.x + area.width * (part.x + part.width));
  const top = Math.round(area.y + area.height * part.y);
  const bottom = Math.round(area.y + area.height * (part.y + part.height));
  return spaced(
    { left, right, top, bottom },
    {
      left: part.x > AT_EDGE,
      right: part.x + part.width < 1 - AT_EDGE,
      top: part.y > AT_EDGE,
      bottom: part.y + part.height < 1 - AT_EDGE,
    },
    between,
  );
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
export function carried(frame: Rect, from: Rect, to: Rect): Rect {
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

/** A frame for a window whose size can't be changed: its own size, in
 *  the middle of where it would have gone, and within the area. */
export function keptSize(frame: Rect, window: Rect, area: Rect): Rect {
  const at = middle(frame);
  return clampTo(
    {
      x: Math.round(at.x - window.width / 2),
      y: Math.round(at.y - window.height / 2),
      width: window.width,
      height: window.height,
    },
    area,
  );
}

/**
 * Where a command puts a window. `step` is how many times in a row the
 * command has been asked for on this window before now (see nextStep): a
 * half asked for again is two thirds, then a third. A window whose size
 * can't be changed keeps it, and goes to the middle of where it would
 * have been. The answer is always within the display's visible part, and
 * the gaps chosen are kept: at the display's edges, and between where two
 * windows would meet.
 */
export function layoutFrame(
  command: LayoutCommand,
  window: Pick<LayoutWindow, 'frame' | 'resizable'>,
  displays: readonly Display[],
  step = 0,
  gaps: Gaps = NO_GAPS,
): LayoutResult {
  const from = displayOf(window.frame, displays);
  if (!from) return { cant: 'no-display' };
  let display = from;
  let frame: Rect;
  const fromArea = layoutArea(from.visible, gaps.edge);
  if (command === 'next-display' || command === 'previous-display') {
    const order = displayOrder(displays);
    if (order.length < 2) return { cant: 'one-display' };
    const at = order.indexOf(from);
    const to = command === 'next-display' ? at + 1 : at - 1;
    display = order[(to + order.length) % order.length];
    frame = carried(
      window.frame,
      fromArea,
      layoutArea(display.visible, gaps.edge),
    );
  } else {
    frame = targetOn(command, window.frame, fromArea, step, gaps.between);
  }
  if (!window.resizable) {
    frame = keptSize(
      frame,
      window.frame,
      layoutArea(display.visible, gaps.edge),
    );
  }
  return { frame, display };
}

/** Where a custom command puts a window: its part of the display the
 *  window is on, with the gaps chosen. */
export function partFrame(
  part: Part,
  window: Pick<LayoutWindow, 'frame' | 'resizable'>,
  displays: readonly Display[],
  gaps: Gaps = NO_GAPS,
): LayoutResult {
  const display = displayOf(window.frame, displays);
  if (!display) return { cant: 'no-display' };
  const area = layoutArea(display.visible, gaps.edge);
  const frame = partOf(area, part, gaps.between);
  return {
    frame: window.resizable ? frame : keptSize(frame, window.frame, area),
    display,
  };
}

/** Where Exact Size puts a window, as well as its size: where it is now,
 *  in the middle, in a corner, or at a point. */
export const EXACT_PLACES = [
  'keep',
  'centre',
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
  'at',
] as const;

export type ExactPlace = (typeof EXACT_PLACES)[number];

export const isExactPlace = (value: unknown): value is ExactPlace =>
  (EXACT_PLACES as readonly unknown[]).includes(value);

/** What Exact Size was asked for. `x` and `y` are for `at` only: points
 *  from the top left of the display's visible part. */
export interface ExactSize {
  width: number;
  height: number;
  place: ExactPlace;
  x?: number;
  y?: number;
}

/**
 * Where Exact Size puts a window: that size, made smaller only if the
 * display's visible part is, and placed as asked. Corners and the middle
 * keep the gap at the display's edges; a point is where it says. `fitted`
 * says it had to be made smaller.
 */
export function exactFrame(
  window: Pick<LayoutWindow, 'frame'>,
  displays: readonly Display[],
  size: ExactSize,
  gaps: Gaps = NO_GAPS,
): (LayoutResult & { fitted?: boolean }) | { cant: CantLayout } {
  const display = displayOf(window.frame, displays);
  if (!display) return { cant: 'no-display' };
  const { visible } = display;
  const area = size.place === 'at' ? visible : layoutArea(visible, gaps.edge);
  const width = Math.min(size.width, area.width);
  const height = Math.min(size.height, area.height);
  const right = area.x + area.width - width;
  const bottom = area.y + area.height - height;
  const at: Record<ExactPlace, [number, number]> = {
    keep: [window.frame.x, window.frame.y],
    centre: [
      area.x + Math.round((area.width - width) / 2),
      area.y + Math.round((area.height - height) / 2),
    ],
    'top-left': [area.x, area.y],
    'top-right': [right, area.y],
    'bottom-left': [area.x, bottom],
    'bottom-right': [right, bottom],
    at: [visible.x + (size.x ?? 0), visible.y + (size.y ?? 0)],
  };
  const [x, y] = at[size.place];
  const frame = clampTo({ x, y, width, height }, area);
  return {
    frame,
    display,
    ...((width < size.width || height < size.height) && { fitted: true }),
  };
}

/** Where a command that stays on its display puts a window there. */
function targetOn(
  command: Exclude<LayoutCommand, 'next-display' | 'previous-display'>,
  frame: Rect,
  area: Rect,
  step: number,
  between: number,
): Rect {
  const cycle = CYCLES[command];
  if (cycle) return cellOf(area, cycle[step % cycle.length], between);
  if (isCell(command)) return cellOf(area, CELLS[command], between);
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
