// SPDX-License-Identifier: GPL-3.0-or-later
// Drag to the Edge to Snap's rules. While a window is dragged by its title
// bar, the pointer touching an edge or a corner of a display shows where
// the window will go, and letting go there lays it out with the matching
// Window Layouts command: the top edge fills, the sides give halves and
// the corners quarters. Holding ⌘ while dragging leaves the drag alone.
//
// The input monitor says only that the left button went down, where the
// pointer is while it is held (a few times a second) and that it came up;
// it never looks at windows. Whether a drag moves a window by its title
// bar is told here from two readings of the window under the pointer: it
// must be pressed near the window's top, and the window must follow the
// pointer at its size. A drag in a window's content, a tab dragged out of
// a strip, or a window being resized is never one.
//
// No imports beyond the window sums, so the core, the app's pages and the
// tests all load it.
import type { ButtonRule, DragRule } from '../input/rules';
import {
  type Display,
  type Gaps,
  layoutFrame,
  type LayoutCommand,
  type LayoutWindow,
  NO_GAPS,
  type Rect,
} from '../windows/layout';

export interface Point {
  x: number;
  y: number;
}

/** Its rules' ids: the left button watched going down and up, and its
 *  drags, plain and with ⌘ held. */
export const SNAP_PRESS_ID = 'press';
export const SNAP_DRAG_ID = 'drag';
export const SNAP_COMMAND_DRAG_ID = 'drag-cmd';

/** How often a drag is said, in milliseconds: often enough for the
 *  preview to keep up with the pointer. */
export const SNAP_DRAG_MS = 25;

/** The overlay that shows where the window will go. */
export const SNAP_OVERLAY_ID = 'window-snap';

/**
 * The rules it gives the input monitor. A plain press of the left button
 * is watched going down and up; with ⌘ (or any other modifier) held as it
 * goes down, it isn't matched at all. Its drags are said plain, and with ⌘
 * held, so that ⌘ pressed during a drag is seen. Nothing is dropped: every
 * click and drag reaches the app as before.
 */
export function snapRules(): { buttons: ButtonRule[]; drags: DragRule[] } {
  return {
    buttons: [{ id: SNAP_PRESS_ID, button: 0, up: true }],
    drags: [
      { id: SNAP_DRAG_ID, button: 0, ms: SNAP_DRAG_MS },
      { id: SNAP_COMMAND_DRAG_ID, button: 0, mods: ['cmd'], ms: SNAP_DRAG_MS },
    ],
  };
}

// ---- Where on a display

/** Where a window can be snapped to. */
export const SNAP_ZONES = [
  'top',
  'left',
  'right',
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
] as const;
export type SnapZone = (typeof SNAP_ZONES)[number];

/** The Window Layouts command each zone does. */
export const SNAP_COMMANDS: Readonly<Record<SnapZone, LayoutCommand>> = {
  top: 'fill',
  left: 'left-half',
  right: 'right-half',
  'top-left': 'top-left-quarter',
  'top-right': 'top-right-quarter',
  'bottom-left': 'bottom-left-quarter',
  'bottom-right': 'bottom-right-quarter',
};

/** How near an edge the pointer must be to touch it, in points: macOS
 *  stops the pointer on the last point inside, so this only allows for
 *  rounding. */
export const SNAP_EDGE = 2;

/** How far along an edge from a corner still counts as the corner, in
 *  points, so a corner isn't a single point to hit. */
export const SNAP_CORNER = 48;

const contains = (rect: Rect, x: number, y: number): boolean =>
  x >= rect.x &&
  y >= rect.y &&
  x < rect.x + rect.width &&
  y < rect.y + rect.height;

const displayAt = (
  displays: readonly Display[],
  x: number,
  y: number,
): Display | null =>
  displays.find((display) => contains(display.frame, x, y)) ?? null;

/** Where the pointer is snapping to, and on which display. */
export interface SnapTarget {
  zone: SnapZone;
  display: Display;
}

/**
 * The zone the pointer touches, on the display it is on; null where it
 * touches none. An edge counts only where the pointer can go no further:
 * one that another display carries on from isn't an edge, as the pointer
 * goes across it. The bottom edge snaps nothing, but its ends are corners.
 */
export function snapZoneAt(
  point: Point,
  displays: readonly Display[],
): SnapTarget | null {
  const { x, y } = point;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const display = displayAt(displays, x, y);
  if (!display) return null;
  const { frame } = display;
  const right = frame.x + frame.width - 1;
  const bottom = frame.y + frame.height - 1;
  // Which sides the pointer can't go past here: nothing is beyond them.
  const freeLeft = !displayAt(displays, frame.x - 1, y);
  const freeRight = !displayAt(displays, right + 1, y);
  const freeTop = !displayAt(displays, x, frame.y - 1);
  const freeBottom = !displayAt(displays, x, bottom + 1);
  // Each of those touched.
  const atLeft = freeLeft && x - frame.x <= SNAP_EDGE;
  const atRight = freeRight && right - x <= SNAP_EDGE;
  const atTop = freeTop && y - frame.y <= SNAP_EDGE;
  const atBottom = freeBottom && bottom - y <= SNAP_EDGE;
  // A corner is one edge touched near another the pointer can't go past
  // either; beside another display, it is only the edge.
  const nearLeft = freeLeft && x - frame.x < SNAP_CORNER;
  const nearRight = freeRight && right - x < SNAP_CORNER;
  const nearTop = freeTop && y - frame.y < SNAP_CORNER;
  const nearBottom = freeBottom && bottom - y < SNAP_CORNER;
  let zone: SnapZone | null = null;
  if ((atLeft && nearTop) || (atTop && nearLeft)) zone = 'top-left';
  else if ((atRight && nearTop) || (atTop && nearRight)) zone = 'top-right';
  else if ((atLeft && nearBottom) || (atBottom && nearLeft)) {
    zone = 'bottom-left';
  } else if ((atRight && nearBottom) || (atBottom && nearRight)) {
    zone = 'bottom-right';
  } else if (atTop) zone = 'top';
  else if (atLeft) zone = 'left';
  else if (atRight) zone = 'right';
  return zone ? { zone, display } : null;
}

/**
 * Where a window snapped to a zone goes: the zone's command worked out on
 * the display the pointer is on, whatever display most of the window is
 * on, with the gaps chosen. A window whose size can't be changed keeps it,
 * in the middle of where it would have gone.
 */
export function snapFrame(
  target: SnapTarget,
  window: Pick<LayoutWindow, 'frame' | 'resizable'>,
  gaps: Gaps = NO_GAPS,
): Rect {
  const result = layoutFrame(
    SNAP_COMMANDS[target.zone],
    window,
    [target.display],
    0,
    gaps,
  );
  // With one display given, there is always one to lay out on.
  return 'cant' in result ? target.display.visible : result.frame;
}

// ---- Telling a window being moved by its title bar

/** How tall a title bar may be, toolbar and all, in points: a press lower
 *  in the window is in its content. */
export const TITLE_BAR = 52;

/** How far the pointer must move before the window under it is looked at,
 *  in points: less is a click, which moves nothing. */
export const SNAP_SLOP = 3;

/** How far it must move again before the window is looked at a second
 *  time, to see whether it followed. */
export const SNAP_FOLLOW = 4;

/** How far a window may lag behind the pointer and still be following it,
 *  in points, at the least, as it is read a moment after the pointer. */
export const FOLLOW_SLACK = 16;

/** Whether a point is in a window's title bar: within the window, near
 *  its top. */
export function inTitleBar(point: Point, frame: Rect): boolean {
  return (
    contains(frame, point.x, point.y) &&
    point.y < frame.y + Math.min(TITLE_BAR, frame.height)
  );
}

/** The window under the pointer, as it was read, and where the pointer
 *  was then. */
export interface SnapSeen {
  point: Point;
  window: LayoutWindow;
}

/** The size two readings of a window may differ by and still be the same
 *  size: apps round what they are given. */
const SAME_SIZE = 2;

/**
 * Whether a window followed the pointer between two readings: it is the
 * same app's, at the same size, and moved as far as the pointer did, give
 * or take how far it lags. One that didn't move, or changed size (being
 * resized by its top edge), didn't.
 */
export function followed(first: SnapSeen, now: SnapSeen): boolean {
  const a = first.window;
  const b = now.window;
  if (a.pid !== b.pid) return false;
  if (
    Math.abs(a.frame.width - b.frame.width) > SAME_SIZE ||
    Math.abs(a.frame.height - b.frame.height) > SAME_SIZE
  ) {
    return false;
  }
  const movedX = b.frame.x - a.frame.x;
  const movedY = b.frame.y - a.frame.y;
  if (Math.hypot(movedX, movedY) < 1) return false;
  const pointerX = now.point.x - first.point.x;
  const pointerY = now.point.y - first.point.y;
  const off = Math.hypot(movedX - pointerX, movedY - pointerY);
  return off <= Math.max(FOLLOW_SLACK, Math.hypot(pointerX, pointerY) / 2);
}

/** A drag of the left button, as far as it has been told. */
export type SnapDrag =
  /** Pressed, and not yet moved far enough to look. */
  | { stage: 'pressed'; press: Point }
  /** The window under the pointer read once, in its title bar. */
  | { stage: 'seen'; press: Point; seen: SnapSeen }
  /** A window being moved by its title bar: which, how big it is, and
   *  where it was before the drag, for Restore. */
  | { stage: 'window'; window: LayoutWindow; from: Rect }
  /** Anything else: it is left alone until the button comes up. */
  | { stage: 'not' };

const away = (a: Point, b: Point): number => Math.hypot(b.x - a.x, b.y - a.y);

/** Whether the window under the pointer should be read for this drag
 *  report: only while it isn't yet known what is being dragged, and only
 *  once the pointer has moved enough to tell. */
export function wantsLook(drag: SnapDrag, point: Point): boolean {
  if (drag.stage === 'pressed') return away(drag.press, point) >= SNAP_SLOP;
  if (drag.stage === 'seen') return away(drag.seen.point, point) >= SNAP_FOLLOW;
  return false;
}

/**
 * The drag once the window under the pointer has been read at `point`
 * (null where there is none), as wantsLook asked. The first reading must
 * find a window that isn't in full screen with the pointer in its title
 * bar; the second, the same window having followed the pointer. Where it
 * was before the drag is worked back from the first reading, as it had
 * already moved with the pointer by then.
 */
export function trackDrag(
  drag: SnapDrag,
  point: Point,
  window: LayoutWindow | null,
): SnapDrag {
  if (drag.stage === 'pressed') {
    if (!window || window.fullScreen || !inTitleBar(point, window.frame)) {
      return { stage: 'not' };
    }
    return { stage: 'seen', press: drag.press, seen: { point, window } };
  }
  if (drag.stage === 'seen') {
    if (!window || !followed(drag.seen, { point, window })) {
      return { stage: 'not' };
    }
    const first = drag.seen.window.frame;
    return {
      stage: 'window',
      window,
      from: {
        ...first,
        x: first.x - (drag.seen.point.x - drag.press.x),
        y: first.y - (drag.seen.point.y - drag.press.y),
      },
    };
  }
  return drag;
}
