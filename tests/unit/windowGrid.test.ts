// SPDX-License-Identifier: GPL-3.0-or-later
// The window grid's sums: which cell is under a point, which cells a window
// covers as the grid shows, what an arrow key or a drag does to what is
// covered, and where the window then goes. Also what the screen may say was
// done on it, and what is refused.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  arrowed,
  cellAt,
  DEFAULT_GRID,
  type GridSelection,
  gridFrame,
  gridStep,
  isGridSide,
  partOfSpan,
  readGridInput,
  sameSelection,
  spanOf,
  startSelection,
} from '../../shared/windows/grid';
import type { Rect } from '../../shared/windows/layout';

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

/** A laptop display's visible part, below the menu bar: cells of 240 by
 *  201.25 points on the grid as it starts. */
const AREA = rect(0, 25, 1440, 805);
/** A second display to the left of the main one. */
const LEFT = rect(-1920, 0, 1920, 1080);

const select = (
  anchor: [number, number],
  cursor: [number, number],
): GridSelection => ({
  anchor: { column: anchor[0], row: anchor[1] },
  cursor: { column: cursor[0], row: cursor[1] },
});

describe('the grid’s size', () => {
  test('starts at six columns by four rows', () => {
    assert.deepEqual(DEFAULT_GRID, { columns: 6, rows: 4 });
  });

  test('is a whole number from 2 to 12 each way', () => {
    for (const good of [2, 6, 12]) assert.ok(isGridSide(good));
    for (const bad of [1, 13, 2.5, '6', null, Number.NaN]) {
      assert.equal(isGridSide(bad), false, String(bad));
    }
  });
});

describe('the cell under a point', () => {
  test('is counted from the area’s top left', () => {
    assert.deepEqual(cellAt(AREA, DEFAULT_GRID, { x: 0, y: 25 }), {
      column: 0,
      row: 0,
    });
    assert.deepEqual(cellAt(AREA, DEFAULT_GRID, { x: 240, y: 25 }), {
      column: 1,
      row: 0,
    });
    assert.deepEqual(cellAt(AREA, DEFAULT_GRID, { x: 1439, y: 829 }), {
      column: 5,
      row: 3,
    });
  });

  test('on a display left of the main one, where points are negative', () => {
    assert.deepEqual(cellAt(LEFT, DEFAULT_GRID, { x: -1, y: 540 }), {
      column: 5,
      row: 2,
    });
    assert.deepEqual(cellAt(LEFT, DEFAULT_GRID, { x: -1920, y: 0 }), {
      column: 0,
      row: 0,
    });
  });

  test('off the grid is the nearest cell at its edge', () => {
    assert.deepEqual(cellAt(AREA, DEFAULT_GRID, { x: -50, y: 2000 }), {
      column: 0,
      row: 3,
    });
    assert.deepEqual(cellAt(AREA, DEFAULT_GRID, { x: 5000, y: 0 }), {
      column: 5,
      row: 0,
    });
  });
});

describe('where the grid starts', () => {
  test('covers the cells the window is on, each edge at the nearest line', () => {
    const start = startSelection(AREA, DEFAULT_GRID, rect(300, 200, 800, 500));
    assert.deepEqual(start, select([1, 1], [4, 2]));
    assert.deepEqual(spanOf(start), { column: 1, row: 1, columns: 4, rows: 2 });
  });

  test('a window that fills the area covers every cell', () => {
    assert.deepEqual(
      startSelection(AREA, DEFAULT_GRID, AREA),
      select([0, 0], [5, 3]),
    );
  });

  test('a window smaller than a cell covers the one its middle is in', () => {
    assert.deepEqual(
      startSelection(AREA, DEFAULT_GRID, rect(700, 400, 100, 50)),
      select([3, 1], [3, 1]),
    );
  });

  test('a window off the area starts at its nearest cells', () => {
    assert.deepEqual(
      startSelection(AREA, DEFAULT_GRID, rect(2000, 100, 400, 300)),
      select([5, 0], [5, 1]),
    );
  });
});

describe('an arrow key', () => {
  const start = select([1, 1], [4, 2]);

  test('moves what is covered by a cell, keeping its size', () => {
    assert.deepEqual(
      arrowed(start, DEFAULT_GRID, 'right', false),
      select([2, 1], [5, 2]),
    );
    assert.deepEqual(
      arrowed(start, DEFAULT_GRID, 'up', false),
      select([1, 0], [4, 1]),
    );
  });

  test('goes no further than the edge', () => {
    const right = select([2, 1], [5, 2]);
    assert.deepEqual(arrowed(right, DEFAULT_GRID, 'right', false), right);
    const top = select([0, 0], [0, 0]);
    assert.deepEqual(arrowed(top, DEFAULT_GRID, 'left', false), top);
    assert.deepEqual(arrowed(top, DEFAULT_GRID, 'up', false), top);
    const all = select([0, 0], [5, 3]);
    assert.deepEqual(arrowed(all, DEFAULT_GRID, 'down', false), all);
  });

  test('moves a selection made from its bottom right corner the same way', () => {
    assert.deepEqual(
      arrowed(select([4, 2], [1, 1]), DEFAULT_GRID, 'down', false),
      select([4, 3], [1, 2]),
    );
  });

  test('with ⇧ grows and shrinks from the corner reached, the other staying', () => {
    let selection = arrowed(start, DEFAULT_GRID, 'right', true);
    assert.deepEqual(selection, select([1, 1], [5, 2]));
    selection = arrowed(selection, DEFAULT_GRID, 'right', true);
    assert.deepEqual(selection, select([1, 1], [5, 2]));
    selection = arrowed(selection, DEFAULT_GRID, 'down', true);
    assert.deepEqual(spanOf(selection), {
      column: 1,
      row: 1,
      columns: 5,
      rows: 3,
    });
    // Shrunk past the corner it started from, it grows the other way.
    let one = select([1, 1], [1, 1]);
    one = arrowed(one, DEFAULT_GRID, 'left', true);
    assert.deepEqual(spanOf(one), { column: 0, row: 1, columns: 2, rows: 1 });
    one = arrowed(one, DEFAULT_GRID, 'left', true);
    assert.deepEqual(spanOf(one), { column: 0, row: 1, columns: 2, rows: 1 });
  });
});

describe('what is done on the grid', () => {
  const start = select([1, 1], [4, 2]);

  test('a drag covers from the cell pressed to the cell the pointer is over', () => {
    const pressed = gridStep(start, false, AREA, DEFAULT_GRID, {
      drag: 'start',
      x: 250,
      y: 30,
    });
    assert.deepEqual(pressed, {
      kind: 'select',
      selection: select([1, 0], [1, 0]),
    });
    if (pressed.kind !== 'select') return;
    const moved = gridStep(pressed.selection, true, AREA, DEFAULT_GRID, {
      drag: 'move',
      x: 1000,
      y: 600,
    });
    assert.deepEqual(moved, {
      kind: 'select',
      selection: select([1, 0], [4, 2]),
    });
    if (moved.kind !== 'select') return;
    // Back up and to the left of where it was pressed: the other way.
    assert.deepEqual(
      gridStep(moved.selection, true, AREA, DEFAULT_GRID, {
        drag: 'move',
        x: 10,
        y: 900,
      }),
      { kind: 'select', selection: select([1, 0], [0, 3]) },
    );
    assert.deepEqual(
      gridStep(moved.selection, true, AREA, DEFAULT_GRID, {
        drag: 'end',
        x: 1000,
        y: 600,
      }),
      { kind: 'place', selection: select([1, 0], [4, 2]) },
    );
  });

  test('a drag the grid didn’t see start starts where it is', () => {
    assert.deepEqual(
      gridStep(start, false, AREA, DEFAULT_GRID, {
        drag: 'end',
        x: 1300,
        y: 800,
      }),
      { kind: 'place', selection: select([5, 3], [5, 3]) },
    );
    assert.deepEqual(
      gridStep(start, false, AREA, DEFAULT_GRID, {
        drag: 'move',
        x: 0,
        y: 25,
      }),
      { kind: 'select', selection: select([0, 0], [0, 0]) },
    );
  });

  test('↵ places what is covered, Esc leaves, and an arrow moves it', () => {
    assert.deepEqual(
      gridStep(start, false, AREA, DEFAULT_GRID, { key: 'enter' }),
      { kind: 'place', selection: start },
    );
    assert.deepEqual(
      gridStep(start, true, AREA, DEFAULT_GRID, { key: 'escape' }),
      { kind: 'leave' },
    );
    assert.deepEqual(
      gridStep(start, false, AREA, DEFAULT_GRID, { key: 'left', shift: true }),
      { kind: 'select', selection: select([1, 1], [3, 2]) },
    );
  });

  test('tells the same selection from another', () => {
    assert.ok(sameSelection(start, select([1, 1], [4, 2])));
    assert.equal(sameSelection(start, select([4, 2], [1, 1])), false);
  });
});

describe('what the screen says was done', () => {
  test('is taken in each of its forms', () => {
    for (const input of [
      { key: 'enter' },
      { key: 'escape' },
      { key: 'left', shift: false },
      { key: 'down', shift: true },
      { drag: 'start', x: -1919.5, y: 0 },
      { drag: 'move', x: 10, y: 20 },
      { drag: 'end', x: 0, y: 0 },
    ]) {
      assert.deepEqual(readGridInput(input), input);
    }
  });

  test('is refused otherwise, whole', () => {
    for (const bad of [
      null,
      'enter',
      [{ key: 'enter' }],
      {},
      { key: 'tab' },
      { key: 'enter', shift: true },
      { key: 'left' },
      { key: 'left', shift: 'yes' },
      { key: 'left', shift: false, repeat: 3 },
      { drag: 'drop', x: 0, y: 0 },
      { drag: 'end', x: 0 },
      { drag: 'end', x: '5', y: 0 },
      { drag: 'end', x: Number.NaN, y: 0 },
      { drag: 'end', x: 0, y: Infinity },
      { drag: 'end', x: 200_000, y: 0 },
      { drag: 'end', x: 0, y: 0, button: 2 },
    ]) {
      assert.equal(readGridInput(bad), null, JSON.stringify(bad));
    }
  });
});

describe('where the window goes', () => {
  const window = { frame: rect(300, 200, 800, 500), resizable: true };

  test('is the cells covered, as fractions of the area', () => {
    assert.deepEqual(
      partOfSpan({ column: 3, row: 1, columns: 3, rows: 2 }, DEFAULT_GRID),
      { x: 0.5, y: 0.25, width: 0.5, height: 0.5 },
    );
    assert.deepEqual(
      gridFrame(AREA, DEFAULT_GRID, select([0, 0], [2, 3]), window),
      rect(0, 25, 720, 805),
    );
    assert.deepEqual(
      gridFrame(AREA, DEFAULT_GRID, select([5, 3], [4, 2]), window),
      rect(960, 428, 480, 402),
    );
  });

  test('keeps the gap between windows where cells meet others', () => {
    const left = gridFrame(
      AREA,
      DEFAULT_GRID,
      select([0, 0], [2, 3]),
      window,
      10,
    );
    const right = gridFrame(
      AREA,
      DEFAULT_GRID,
      select([3, 0], [5, 3]),
      window,
      10,
    );
    assert.deepEqual(left, rect(0, 25, 715, 805));
    assert.deepEqual(right, rect(725, 25, 715, 805));
    assert.equal(right.x - (left.x + left.width), 10);
  });

  test('a window whose size can’t be changed keeps it, in the middle of the cells', () => {
    assert.deepEqual(
      gridFrame(AREA, DEFAULT_GRID, select([0, 0], [2, 3]), {
        frame: rect(900, 100, 400, 300),
        resizable: false,
      }),
      rect(160, 278, 400, 300),
    );
  });
});
