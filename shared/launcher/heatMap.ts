// SPDX-License-Identifier: GPL-3.0-or-later
// A grid drawn as a heat map: each cell a block whose size is its weight
// (an app's memory) and whose colour is its heat (its share of the
// processor). Where each block goes, which block an arrow key moves to, and
// which blocks are too small to read and so joined into one, are decided
// here, so every face draws and moves alike. No Electron, Node or React
// imports, so the launcher page, the core and the unit tests all load it.
import type { GridMove } from './grid';
import type { GridCell } from './views';

/** A block's place, in the units the map was laid out in, from its top
 *  left corner. */
export interface MapBlock {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A block smaller than this share of the whole is too small to read. */
export const MIN_SHARE = 0.015;

/** As much of a cell as laying it out needs. */
type Weighed = Pick<GridCell, 'id' | 'block'>;

/** A block's weight, if it has one that can be drawn. */
const weightOf = ({ block }: Weighed): number | null =>
  block && Number.isFinite(block.weight) && block.weight > 0
    ? block.weight
    : null;

/**
 * Where each block goes in a map `width` by `height`, the heaviest first,
 * as near to square as they can be (a squarified treemap): each block's
 * area is its share of the whole. Cells with no weight above zero are left
 * out; equal weights keep the order they came in.
 */
export function layoutMap(
  cells: readonly Weighed[],
  width: number,
  height: number,
): MapBlock[] {
  if (!(width > 0) || !(height > 0)) return [];
  const weighed = cells
    .map((cell, place) => ({ id: cell.id, weight: weightOf(cell), place }))
    .filter(
      (one): one is { id: string; weight: number; place: number } =>
        one.weight !== null,
    )
    .sort((a, b) => b.weight - a.weight || a.place - b.place);
  const total = weighed.reduce((sum, { weight }) => sum + weight, 0);
  if (total <= 0) return [];
  const scale = (width * height) / total;
  const items = weighed.map(({ id, weight }) => ({ id, area: weight * scale }));

  const blocks: MapBlock[] = [];
  let rect = { x: 0, y: 0, width, height };
  let row: { id: string; area: number }[] = [];
  for (let at = 0; at < items.length; ) {
    const side = Math.min(rect.width, rect.height);
    const next = [...row, items[at]];
    if (row.length === 0 || worst(next, side) <= worst(row, side)) {
      row = next;
      at += 1;
      continue;
    }
    rect = placeRow(row, rect, blocks);
    row = [];
  }
  if (row.length > 0) placeRow(row, rect, blocks);
  return blocks;
}

/** How far from square the worst block of a row along `side` would be. */
function worst(row: readonly { area: number }[], side: number): number {
  const sum = row.reduce((total, { area }) => total + area, 0);
  let most = 0;
  for (const { area } of row) {
    most = Math.max(
      most,
      (side * side * area) / (sum * sum),
      (sum * sum) / (side * side * area),
    );
  }
  return most;
}

/** Lays a row along the shorter side of what is left, and gives what is
 *  left after it. */
function placeRow(
  row: readonly { id: string; area: number }[],
  rect: { x: number; y: number; width: number; height: number },
  blocks: MapBlock[],
): { x: number; y: number; width: number; height: number } {
  const sum = row.reduce((total, { area }) => total + area, 0);
  // Down the left of a wide space, or across the top of a tall one.
  if (rect.width >= rect.height) {
    const across = sum / rect.height;
    let y = rect.y;
    for (const { id, area } of row) {
      const height = area / across;
      blocks.push({ id, x: rect.x, y, width: across, height });
      y += height;
    }
    return {
      x: rect.x + across,
      y: rect.y,
      width: Math.max(0, rect.width - across),
      height: rect.height,
    };
  }
  const down = sum / rect.width;
  let x = rect.x;
  for (const { id, area } of row) {
    const width = area / down;
    blocks.push({ id, x, y: rect.y, width, height: down });
    x += width;
  }
  return {
    x: rect.x,
    y: rect.y + down,
    width: rect.width,
    height: Math.max(0, rect.height - down),
  };
}

/** What two lengths along one axis share. */
const overlap = (a: number, aEnd: number, b: number, bEnd: number) =>
  Math.min(aEnd, bEnd) - Math.max(a, b);

/** Room for the sums above to be a little off. */
const EPSILON = 1e-6;

/**
 * The block a move goes to, by id; null for a map with no blocks. An arrow
 * goes to the block beside this one on screen in that direction: of those
 * that touch it there, the one it shares the most edge with. At an edge of
 * the map the selection stays. ⌘↑ and ⌘↓ go to the largest block and the
 * smallest, and the page keys move as the arrows up and down do. With
 * nothing selected, or a block that has gone, the move starts from the
 * largest.
 */
export function moveInMap(
  layout: readonly MapBlock[],
  selectedId: string | null,
  move: GridMove,
): string | null {
  if (layout.length === 0) return null;
  const from = layout.find(({ id }) => id === selectedId) ?? layout[0];
  if (move === 'first') return layout[0].id;
  if (move === 'last') return (layout.at(-1) as MapBlock).id;
  const way = move === 'page-up' ? 'up' : move === 'page-down' ? 'down' : move;
  let best: { id: string; gap: number; shared: number } | null = null;
  for (const block of layout) {
    if (block.id === from.id) continue;
    const gap =
      way === 'right'
        ? block.x - (from.x + from.width)
        : way === 'left'
          ? from.x - (block.x + block.width)
          : way === 'down'
            ? block.y - (from.y + from.height)
            : from.y - (block.y + block.height);
    const shared =
      way === 'left' || way === 'right'
        ? overlap(from.y, from.y + from.height, block.y, block.y + block.height)
        : overlap(from.x, from.x + from.width, block.x, block.x + block.width);
    if (gap < -EPSILON || shared <= EPSILON) continue;
    if (
      !best ||
      gap < best.gap - EPSILON ||
      (Math.abs(gap - best.gap) <= EPSILON && shared > best.shared + EPSILON)
    ) {
      best = { id: block.id, gap, shared };
    }
  }
  return best?.id ?? from.id;
}

/**
 * The cells with those too small to read (under `minShare` of the whole)
 * joined into one, made by `others` and placed last: its weight is theirs
 * together, and its heat their heat weighed by size. One small block alone
 * is left as it is. Cells with no weight are left out.
 */
export function joinSmall<T extends GridCell>(
  cells: readonly T[],
  others: (joined: readonly T[]) => GridCell,
  minShare = MIN_SHARE,
): GridCell[] {
  const weighed = cells.filter((cell) => weightOf(cell) !== null);
  const total = weighed.reduce((sum, cell) => sum + (weightOf(cell) ?? 0), 0);
  const small = weighed.filter(
    (cell) => (weightOf(cell) ?? 0) / total < minShare,
  );
  if (small.length < 2) return [...weighed];
  const weight = small.reduce((sum, cell) => sum + (weightOf(cell) ?? 0), 0);
  const heat =
    small.reduce(
      (sum, cell) =>
        sum + (weightOf(cell) ?? 0) * clampHeat(cell.block?.heat ?? 0),
      0,
    ) / weight;
  const joined = others(small);
  return [
    ...weighed.filter((cell) => !small.includes(cell)),
    {
      ...joined,
      block: { lines: joined.block?.lines ?? [], weight, heat },
    },
  ];
}

/** A heat as it is drawn: from 0 to 1, and 0 for one that isn't a number. */
export const clampHeat = (heat: number): number =>
  Number.isFinite(heat) ? Math.min(1, Math.max(0, heat)) : 0;
