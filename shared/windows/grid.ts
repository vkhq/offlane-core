// SPDX-License-Identifier: GPL-3.0-or-later
// The window grid: a display cut into columns and rows, drawn over it, on
// which the person covers cells by dragging or with the arrow keys, and the
// window in front then takes that area. What is covered, how a key or a
// drag changes it, and where the window then goes are worked out here; the
// launcher's screen only draws the grid and says what was pressed. Points
// are from the main display's top left, with y growing downwards, as in
// layout.ts beside this. No Electron, Node or React imports, so the pages,
// the core and the unit tests all load it.
import { keptSize, type Part, partOf, type Rect } from './layout';

/** How many columns and rows a display is cut into. */
export interface GridSize {
  columns: number;
  rows: number;
}

/** The grid a display is cut into until the person chooses another. */
export const DEFAULT_GRID: GridSize = { columns: 6, rows: 4 };

/** The fewest and most columns or rows: fewer is a half, more are cells
 *  too small to aim at. */
export const MIN_GRID_SIDE = 2;
export const MAX_GRID_SIDE = 12;

/** Whether something is a number of columns or rows a grid may have. */
export const isGridSide = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= MIN_GRID_SIDE &&
  value <= MAX_GRID_SIDE;

/** One cell, by its column and row, counted from the top left. */
export interface GridCell {
  column: number;
  row: number;
}

/**
 * What is covered: every cell between where the selection started (the
 * anchor, which stays) and where it has reached (the cursor, which keys
 * with ⇧ and a drag move), both included.
 */
export interface GridSelection {
  anchor: GridCell;
  cursor: GridCell;
}

/** The cells covered, as where they start and how many each way. */
export interface GridSpan {
  column: number;
  row: number;
  columns: number;
  rows: number;
}

/** The cells a selection covers. */
export function spanOf({ anchor, cursor }: GridSelection): GridSpan {
  const column = Math.min(anchor.column, cursor.column);
  const row = Math.min(anchor.row, cursor.row);
  return {
    column,
    row,
    columns: Math.abs(anchor.column - cursor.column) + 1,
    rows: Math.abs(anchor.row - cursor.row) + 1,
  };
}

/** A span as fractions of the display, as a custom command's part is, so
 *  the gaps are kept as every other command keeps them. */
export const partOfSpan = (span: GridSpan, size: GridSize): Part => ({
  x: span.column / size.columns,
  y: span.row / size.rows,
  width: span.columns / size.columns,
  height: span.rows / size.rows,
});

/**
 * Where a window goes for the cells covered: their part of `area`, the
 * part of the display the grid was cut from, drawn in from the windows
 * beside it by the gap between windows. A window whose size can't be
 * changed keeps it, in the middle of the cells and within the area.
 */
export function gridFrame(
  area: Rect,
  size: GridSize,
  selection: GridSelection,
  window: { frame: Rect; resizable: boolean },
  between = 0,
): Rect {
  const frame = partOf(area, partOfSpan(spanOf(selection), size), between);
  return window.resizable ? frame : keptSize(frame, window.frame, area);
}

const clamp = (value: number, low: number, high: number) =>
  Math.min(Math.max(value, low), high);

/** A cell made to be on the grid. */
const onGrid = (cell: GridCell, size: GridSize): GridCell => ({
  column: clamp(cell.column, 0, size.columns - 1),
  row: clamp(cell.row, 0, size.rows - 1),
});

/**
 * The cell under a point, on a grid laid over `area`. A point off the
 * grid is taken as the nearest cell at its edge, so a drag that goes past
 * the edge of the display still reaches the last column or row.
 */
export function cellAt(
  area: Rect,
  size: GridSize,
  point: { x: number; y: number },
): GridCell {
  const across = ((point.x - area.x) / area.width) * size.columns;
  const down = ((point.y - area.y) / area.height) * size.rows;
  return onGrid({ column: Math.floor(across), row: Math.floor(down) }, size);
}

/**
 * Where the grid starts: the cells the window covers now, so that one
 * arrow key moves it by a cell and ⇧ with one grows it. Each edge goes to
 * the nearest line of the grid, and a window smaller than a cell covers
 * the one its middle is in. A window off the area starts at its nearest
 * cells.
 */
export function startSelection(
  area: Rect,
  size: GridSize,
  window: Rect,
): GridSelection {
  const line = (at: number, from: number, length: number, count: number) =>
    clamp(Math.round(((at - from) / length) * count), 0, count);
  let left = line(window.x, area.x, area.width, size.columns);
  let right = line(window.x + window.width, area.x, area.width, size.columns);
  let top = line(window.y, area.y, area.height, size.rows);
  let bottom = line(window.y + window.height, area.y, area.height, size.rows);
  if (right <= left || bottom <= top) {
    const middle = cellAt(area, size, {
      x: window.x + window.width / 2,
      y: window.y + window.height / 2,
    });
    if (right <= left) [left, right] = [middle.column, middle.column + 1];
    if (bottom <= top) [top, bottom] = [middle.row, middle.row + 1];
  }
  return {
    anchor: { column: left, row: top },
    cursor: { column: right - 1, row: bottom - 1 },
  };
}

/** An arrow key, as the screen names it. */
export type GridArrow = 'left' | 'right' | 'up' | 'down';

const STEPS: Record<GridArrow, GridCell> = {
  left: { column: -1, row: 0 },
  right: { column: 1, row: 0 },
  up: { column: 0, row: -1 },
  down: { column: 0, row: 1 },
};

/**
 * What an arrow key does. On its own it moves what is covered by one cell,
 * keeping its size, and goes no further than the edge. With ⇧ it moves the
 * corner the selection has reached, so it grows or shrinks, while the
 * corner it started from stays.
 */
export function arrowed(
  selection: GridSelection,
  size: GridSize,
  arrow: GridArrow,
  extend: boolean,
): GridSelection {
  const step = STEPS[arrow];
  if (extend) {
    return {
      anchor: selection.anchor,
      cursor: onGrid(
        {
          column: selection.cursor.column + step.column,
          row: selection.cursor.row + step.row,
        },
        size,
      ),
    };
  }
  const span = spanOf(selection);
  // As far as the step goes while every covered cell stays on the grid.
  const column = clamp(
    step.column,
    -span.column,
    size.columns - (span.column + span.columns),
  );
  const row = clamp(step.row, -span.row, size.rows - (span.row + span.rows));
  const by = (cell: GridCell): GridCell => ({
    column: cell.column + column,
    row: cell.row + row,
  });
  return { anchor: by(selection.anchor), cursor: by(selection.cursor) };
}

/** Whether two selections cover the same cells from the same corner. */
export const sameSelection = (a: GridSelection, b: GridSelection): boolean =>
  a.anchor.column === b.anchor.column &&
  a.anchor.row === b.anchor.row &&
  a.cursor.column === b.cursor.column &&
  a.cursor.row === b.cursor.row;

/** What the screen says was done on the grid. */
export type GridInput =
  /** An arrow key, with ⇧ or without. */
  | { key: GridArrow; shift: boolean }
  /** ↵ puts the window there; Esc leaves it where it was. The screen says
   *  `escape` too when the grid loses the keys to another window. */
  | { key: 'enter' | 'escape' }
  /** The pointer went down on the grid, moved with it held, or came up,
   *  at a point from the main display's top left. */
  | { drag: 'start' | 'move' | 'end'; x: number; y: number };

/** The furthest from the main display's corner a point is taken: more
 *  than any arrangement of displays reaches. */
const MAX_FAR = 100_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const only = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

const isPoint = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  Math.abs(value) <= MAX_FAR;

/**
 * What the screen says was done on the grid, which is untrusted: one of
 * the inputs above with nothing else in it, or null.
 */
export function readGridInput(value: unknown): GridInput | null {
  if (!isRecord(value)) return null;
  if ('key' in value) {
    const { key, shift } = value;
    if (key === 'enter' || key === 'escape') {
      return only(value, ['key']) ? { key } : null;
    }
    if (key === 'left' || key === 'right' || key === 'up' || key === 'down') {
      if (!only(value, ['key', 'shift']) || typeof shift !== 'boolean') {
        return null;
      }
      return { key, shift };
    }
    return null;
  }
  const { drag, x, y } = value;
  if (drag !== 'start' && drag !== 'move' && drag !== 'end') return null;
  if (!only(value, ['drag', 'x', 'y']) || !isPoint(x) || !isPoint(y)) {
    return null;
  }
  return { drag, x, y };
}

/** What an input comes to: the grid as it is now, and whether to put the
 *  window there, leave it, or go on. */
export type GridStep =
  | { kind: 'select'; selection: GridSelection }
  | { kind: 'place'; selection: GridSelection }
  | { kind: 'leave' };

/**
 * What an input does to the grid. A drag starts a new selection at the
 * cell pressed, reaches the cell the pointer is over as it moves, and puts
 * the window there as it comes up. A drag that never started (the press
 * was before the grid showed) starts where it comes up.
 */
export function gridStep(
  selection: GridSelection,
  dragging: boolean,
  area: Rect,
  size: GridSize,
  input: GridInput,
): GridStep {
  if ('key' in input) {
    switch (input.key) {
      case 'enter':
        return { kind: 'place', selection };
      case 'escape':
        return { kind: 'leave' };
      default:
        return {
          kind: 'select',
          selection: arrowed(selection, size, input.key, input.shift),
        };
    }
  }
  const cell = cellAt(area, size, input);
  const anchor = input.drag === 'start' || !dragging ? cell : selection.anchor;
  const next = { anchor, cursor: cell };
  return input.drag === 'end'
    ? { kind: 'place', selection: next }
    : { kind: 'select', selection: next };
}

/** The words the grid shows, so the person knows what it takes. */
export const GRID_HINT =
  'Drag across the cells, or use ←↑↓→ and ⇧ to grow. ↵ places the window; Esc leaves it.';
