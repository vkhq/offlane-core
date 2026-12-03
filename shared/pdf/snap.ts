// Where a thing being placed, moved or resized comes to rest. Near a page's
// edges and middles, or the edges and middles of a target the tool gives (a
// signature field, a "Sign here" line), it snaps to them, and a guide shows
// the line it snapped to. Over a target, a thing being placed fits itself
// into it.
//
// Everything is in points on the page as it is seen. How near counts as
// near is given in points too: the screen turns a few pixels into points at
// the zoom it shows.
//
// No Electron, Node, React or engine imports, so the page and the unit
// tests load it.

import type { Box } from './jobs';
import { type Size, keepWithin, saneSize } from './place';

/** Something to snap to: a box, as an empty form field is, or a line to
 *  sit on, whose bottom is the line. `name` says what it is. */
export interface SnapTarget {
  box: Box;
  kind: 'field' | 'line';
  name?: string;
}

/** A line shown while something snaps to it: `at` across (`x`) or down
 *  (`y`), from `from` to `to` along the other way. */
export interface Guide {
  axis: 'x' | 'y';
  at: number;
  from: number;
  to: number;
}

/** How near, in CSS pixels, a thing snaps: the screen turns it into
 *  points at its zoom. */
export const SNAP_PIXELS = 6;

/** Room left inside a field round what is fitted into it, in points. */
export const FIELD_INSET = 2;

/** The most targets on one page that are looked at: a PDF made to have
 *  thousands of fields doesn't make every move slow. */
export const MAX_TARGETS = 500;

/** Targets whose boxes are numbers that make sense, at most `MAX_TARGETS`
 *  of them: what a PDF gives may not be. */
export function usableTargets(
  targets: readonly SnapTarget[],
): readonly SnapTarget[] {
  const usable: SnapTarget[] = [];
  for (const target of targets) {
    if (usable.length >= MAX_TARGETS) break;
    const box = target?.box;
    if (!Array.isArray(box) || box.length !== 4) continue;
    if (!box.every((side) => typeof side === 'number' && Number.isFinite(side)))
      continue;
    if (box[2] < 0 || box[3] < 0) continue;
    if (target.kind !== 'field' && target.kind !== 'line') continue;
    usable.push(target);
  }
  return usable.length === targets.length ? targets : usable;
}

/** A line to snap to on one axis, and how long its guide is. */
interface Line {
  at: number;
  from: number;
  to: number;
}

/** The lines on one axis: the page's edges and middle, then each
 *  target's near edge, middle and far edge. */
function linesOf(
  axis: 'x' | 'y',
  size: Size,
  targets: readonly SnapTarget[],
): Line[] {
  const [w, h] = saneSize(size);
  const length = axis === 'x' ? w : h;
  const across = axis === 'x' ? h : w;
  const lines: Line[] = [0, length / 2, length].map((at) => ({
    at,
    from: 0,
    to: across,
  }));
  for (const { box } of usableTargets(targets)) {
    const [x, y, bw, bh] = box;
    const [start, side, otherStart, otherSide] =
      axis === 'x' ? [x, bw, y, bh] : [y, bh, x, bw];
    for (const at of [start, start + side / 2, start + side])
      lines.push({ at, from: otherStart, to: otherStart + otherSide });
  }
  return lines;
}

/**
 * The nearest snap for edges at `edges` on one axis: how far to shift them
 * and the line they meet, or null when none is within `near`. Earlier
 * lines win a tie, so a page's edge comes before a target's.
 */
function nearest(
  edges: readonly number[],
  lines: readonly Line[],
  near: number,
): { shift: number; line: Line } | null {
  let best: { shift: number; line: Line } | null = null;
  for (const line of lines)
    for (const edge of edges) {
      const shift = line.at - edge;
      if (Math.abs(shift) > near) continue;
      if (!best || Math.abs(shift) < Math.abs(best.shift))
        best = { shift, line };
    }
  return best;
}

/** A guide along a line, long enough to reach the box that met it. */
function guideFor(axis: 'x' | 'y', line: Line, box: Box): Guide {
  const [x, y, w, h] = box;
  const [start, end] = axis === 'x' ? [y, y + h] : [x, x + w];
  return {
    axis,
    at: line.at,
    from: Math.min(line.from, start),
    to: Math.max(line.to, end),
  };
}

export interface Snapped {
  box: Box;
  guides: Guide[];
}

/**
 * A box being moved, snapped: its left, middle or right to the nearest
 * line across within `near` points, and its top, middle or bottom down,
 * each way on its own. Kept on the page.
 */
export function snapMove(
  box: Box,
  size: Size,
  targets: readonly SnapTarget[],
  near: number,
  keepShape: boolean,
): Snapped {
  const kept = keepWithin(box, size, keepShape);
  const [x, y, w, h] = kept;
  const across = nearest(
    [x, x + w / 2, x + w],
    linesOf('x', size, targets),
    near,
  );
  const down = nearest(
    [y, y + h / 2, y + h],
    linesOf('y', size, targets),
    near,
  );
  const moved = keepWithin(
    [x + (across?.shift ?? 0), y + (down?.shift ?? 0), w, h],
    size,
    keepShape,
  );
  const guides: Guide[] = [];
  if (across) guides.push(guideFor('x', across.line, moved));
  if (down) guides.push(guideFor('y', down.line, moved));
  return { box: moved, guides };
}

/** Which corner of a box is being dragged; the one across from it stays. */
export type Corner = 'nw' | 'ne' | 'sw' | 'se';

/** Which side of a box is being dragged, for a box that may change
 *  shape; the side across from it stays. */
export type Side = 'n' | 'e' | 's' | 'w';

export type Grip = Corner | Side;

/** Which edges a grip moves: -1 the near one (left or top), 1 the far
 *  one, 0 neither. */
const GRIP_MOVES: Record<Grip, readonly [number, number]> = {
  nw: [-1, -1],
  ne: [1, -1],
  sw: [-1, 1],
  se: [1, 1],
  n: [0, -1],
  s: [0, 1],
  w: [-1, 0],
  e: [1, 0],
};

/**
 * A box from `start` with its grip dragged by `by` points: the edges the
 * grip holds move, the others stay. Keeping its shape, it grows by the
 * larger of the two ways, about the corner across from the grip. Its
 * moving edges snap to the nearest lines within `near` (0: not at all);
 * then it is kept on the page and no smaller than `min` a side.
 */
export function snapResize(
  start: Box,
  grip: Grip,
  by: readonly [number, number],
  size: Size,
  targets: readonly SnapTarget[],
  near: number,
  keepShape: boolean,
  min: number,
): Snapped {
  const [pw, ph] = saneSize(size);
  const [sx, sy, sw, sh] = start;
  const [mx, my] = GRIP_MOVES[grip];
  // The fixed edges, and how far each moving one may go: to the page's
  // edge, and no nearer the fixed edge than `min`.
  const fixedX = mx < 0 ? sx + sw : sx;
  const fixedY = my < 0 ? sy + sh : sy;
  const roomX = mx < 0 ? fixedX : pw - fixedX;
  const roomY = my < 0 ? fixedY : ph - fixedY;
  let w = mx === 0 ? sw : sw + mx * by[0];
  let h = my === 0 ? sh : sh + my * by[1];
  const lines = {
    x: mx === 0 ? [] : linesOf('x', size, targets),
    y: my === 0 ? [] : linesOf('y', size, targets),
  };
  const guides: Guide[] = [];

  if (keepShape) {
    // The drag sets the size first, by the larger of the two ways, so a
    // line met by the other way can't hold it back; then whichever moving
    // edge is nearer a line snaps to it, and the other follows.
    let ratio =
      mx === 0 ? h / sh : my === 0 ? w / sw : Math.max(w / sw, h / sh);
    if (near > 0) {
      const edgeX = mx < 0 ? fixedX - sw * ratio : fixedX + sw * ratio;
      const edgeY = my < 0 ? fixedY - sh * ratio : fixedY + sh * ratio;
      const across = mx === 0 ? null : nearest([edgeX], lines.x, near);
      const down = my === 0 ? null : nearest([edgeY], lines.y, near);
      if (across && (!down || Math.abs(across.shift) <= Math.abs(down.shift))) {
        ratio = (sw * ratio + mx * across.shift) / sw;
        guides.push(
          guideFor(
            'x',
            across.line,
            boxFrom(fixedX, fixedY, mx, my, sw * ratio, sh * ratio),
          ),
        );
      } else if (down) {
        ratio = (sh * ratio + my * down.shift) / sh;
        guides.push(
          guideFor(
            'y',
            down.line,
            boxFrom(fixedX, fixedY, mx, my, sw * ratio, sh * ratio),
          ),
        );
      }
    }
    // Within the room there is, and no smaller than `min`.
    ratio = Math.min(ratio, roomX / sw, roomY / sh);
    ratio = Math.max(ratio, min / Math.min(sw, sh));
    w = sw * ratio;
    h = sh * ratio;
  } else {
    // Each moving edge snaps on its own.
    if (near > 0) {
      const edgeX = mx < 0 ? fixedX - w : fixedX + w;
      const edgeY = my < 0 ? fixedY - h : fixedY + h;
      const across = mx === 0 ? null : nearest([edgeX], lines.x, near);
      const down = my === 0 ? null : nearest([edgeY], lines.y, near);
      if (across) w += mx * across.shift;
      if (down) h += my * down.shift;
      const box = boxFrom(fixedX, fixedY, mx, my, w, h);
      if (across) guides.push(guideFor('x', across.line, box));
      if (down) guides.push(guideFor('y', down.line, box));
    }
    w = Math.min(roomX, Math.max(min, w));
    h = Math.min(roomY, Math.max(min, h));
  }
  const box = keepWithin(
    boxFrom(fixedX, fixedY, mx, my, w, h),
    size,
    keepShape,
  );
  // A guide is shown only if the edge still meets its line.
  const meets = guides.filter((guide) => {
    const edges =
      guide.axis === 'x'
        ? [box[0], box[0] + box[2]]
        : [box[1], box[1] + box[3]];
    return edges.some((edge) => Math.abs(edge - guide.at) < 0.001);
  });
  return { box, guides: meets };
}

/** A box from its fixed edges and size: where `m` is -1 the fixed edge is
 *  its far one. For a side grip (0 on an axis), the box keeps its place
 *  that way, so `fixed` is its near edge. */
function boxFrom(
  fixedX: number,
  fixedY: number,
  mx: number,
  my: number,
  w: number,
  h: number,
): Box {
  return [mx < 0 ? fixedX - w : fixedX, my < 0 ? fixedY - h : fixedY, w, h];
}

/**
 * The target a point is over or within `near` of: the nearest, and the
 * smaller of two that hold it, as a field inside a larger one is the one
 * meant. Null if none.
 */
export function targetAt(
  point: readonly [number, number],
  targets: readonly SnapTarget[],
  near: number,
): SnapTarget | null {
  let best: SnapTarget | null = null;
  let bestScore = Infinity;
  for (const target of usableTargets(targets)) {
    const [x, y, w, h] = target.box;
    // A line's target reaches up above it, where what sits on it goes.
    const top = target.kind === 'line' ? y - LINE_REACH : y;
    const dx = Math.max(x - point[0], 0, point[0] - (x + w));
    const dy = Math.max(top - point[1], 0, point[1] - (y + h));
    const away = Math.hypot(dx, dy);
    if (away > near) continue;
    const score = away * 1e9 + w * (y + h - top);
    if (score < bestScore) {
      best = target;
      bestScore = score;
    }
  }
  return best;
}

/** How far above a line its target reaches, in points. */
export const LINE_REACH = 36;

/**
 * A thing of `want` (width and height in points) fitted to a target: into
 * a field, as large as fits inside it and in its middle; onto a line, its
 * bottom on the line from the line's start, no wider than the line. Kept
 * on the page.
 */
export function fitTo(
  want: readonly [number, number],
  target: SnapTarget,
  size: Size,
  keepShape: boolean,
): Box {
  const [ww, wh] = want;
  const [x, y, w, h] = target.box;
  if (target.kind === 'field') {
    const roomW = Math.max(1, w - 2 * FIELD_INSET);
    const roomH = Math.max(1, h - 2 * FIELD_INSET);
    if (!keepShape) return keepWithin([x, y, w, h], size, false);
    const fit = Math.min(roomW / ww, roomH / wh);
    const fw = ww * fit;
    const fh = wh * fit;
    return keepWithin([x + (w - fw) / 2, y + (h - fh) / 2, fw, fh], size, true);
  }
  // Onto a line: no wider than the line, and its bottom on it.
  const fit = Math.min(1, Math.max(1, w - FIELD_INSET) / ww);
  const fw = ww * fit;
  const fh = keepShape ? wh * fit : wh;
  return keepWithin([x + FIELD_INSET, y + h - fh, fw, fh], size, keepShape);
}
