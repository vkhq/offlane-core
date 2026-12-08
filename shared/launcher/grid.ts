// SPDX-License-Identifier: GPL-3.0-or-later
// Moving the selection in a grid view: which cell a key goes to, across the
// rows of a section and from one section to the next. Decided here, from
// the cells and the number in a row that the view gives, so every face
// moves alike. No Electron, Node or React imports, so the launcher page,
// the core and the unit tests all load it.
import { type KeyPress, moveOf, type MoveKeys } from './moveKeys';

/** Where a key moves the selection in a grid. */
export type GridMove =
  | 'left'
  | 'right'
  | 'up'
  | 'down'
  | 'page-up'
  | 'page-down'
  | 'first'
  | 'last';

/** How many rows the page keys move by. */
export const GRID_PAGE_ROWS = 4;

/** The arrow keys, which belong to no set. */
const ARROW_MOVES: Record<string, GridMove> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
};

/** The keys that go to either end, held with ⌘ as in any list on a Mac. */
const END_MOVES: Record<string, GridMove> = {
  ArrowUp: 'first',
  ArrowDown: 'last',
};

/**
 * Where a key press moves a grid's selection, or null when it doesn't. The
 * arrows alone move it, ← and → too: a grid's search field gives them up,
 * as there is a cell to either side. With ⌥ or ⇧ an arrow keeps its meaning
 * in the field (a word along, or selecting), and so do ⌘← and ⌘→. ⌘↑ and
 * ⌘↓ go to the first and the last cell. The ⌃ keys and the page keys move
 * as they do in a list.
 */
export function gridMoveOf(press: KeyPress, sets: MoveKeys): GridMove | null {
  const { key, ctrlKey, metaKey, altKey, shiftKey } = press;
  if (Object.hasOwn(ARROW_MOVES, key)) {
    if (ctrlKey || altKey || shiftKey) return null;
    if (!metaKey) return ARROW_MOVES[key];
    return Object.hasOwn(END_MOVES, key) ? END_MOVES[key] : null;
  }
  return moveOf(press, sets);
}

/** As much of a grid as moving in it needs. */
export type GridCells = ReadonlyArray<{
  cells: ReadonlyArray<{ id: string }>;
}>;

/** The grid as rows of cell ids, top to bottom; a section with no cells
 *  has no rows, as it isn't shown. */
export function gridRows(sections: GridCells, columns: number): string[][] {
  // A view from a file or another program may say anything.
  const across = Number.isSafeInteger(columns) && columns > 0 ? columns : 1;
  const rows: string[][] = [];
  for (const { cells } of sections) {
    for (let at = 0; at < cells.length; at += across) {
      rows.push(cells.slice(at, at + across).map(({ id }) => id));
    }
  }
  return rows;
}

/**
 * The cell a move goes to, by id; null for a grid with no cells.
 *
 * With nothing selected (null, or a cell that has gone) the first cell is
 * where the move starts from, as it is the one shown selected. ← and →
 * go through the cells in reading order, from the end of a row to the
 * start of the next and from one section into the next. ↑ and ↓ keep the
 * column, into the next section too; a row too short for it gives its last
 * cell. At an edge the selection stays where it is: nothing wraps round.
 */
export function moveInGrid(
  sections: GridCells,
  columns: number,
  selectedId: string | null,
  move: GridMove,
  pageRows = GRID_PAGE_ROWS,
): string | null {
  const rows = gridRows(sections, columns);
  if (rows.length === 0) return null;
  let row = 0;
  let column = 0;
  if (selectedId !== null) {
    const found = rows.findIndex((ids) => ids.includes(selectedId));
    if (found !== -1) {
      row = found;
      column = rows[found].indexOf(selectedId);
    }
  }
  const last = rows.length - 1;
  const inRow = (at: number) => {
    const ids = rows[Math.min(Math.max(at, 0), last)];
    return ids[Math.min(column, ids.length - 1)];
  };
  switch (move) {
    case 'left':
      if (column > 0) return rows[row][column - 1];
      return row > 0 ? (rows[row - 1].at(-1) as string) : rows[row][column];
    case 'right':
      if (column < rows[row].length - 1) return rows[row][column + 1];
      return row < last ? rows[row + 1][0] : rows[row][column];
    case 'up':
      return inRow(row - 1);
    case 'down':
      return inRow(row + 1);
    case 'page-up':
      return inRow(row - Math.max(1, pageRows));
    case 'page-down':
      return inRow(row + Math.max(1, pageRows));
    case 'first':
      return rows[0][0];
    case 'last':
      return rows[last].at(-1) as string;
  }
}
