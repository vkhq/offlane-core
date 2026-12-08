import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type GridMove,
  gridMoveOf,
  gridRows,
  moveInGrid,
} from '../../shared/launcher/grid';
import { DEFAULT_MOVE_KEYS } from '../../shared/launcher/moveKeys';
import {
  applyPatch,
  type GridView,
  type ListView,
  type OpenView,
  stackReducer,
} from '../../shared/launcher/views';

const cells = (...ids: string[]) => ({ cells: ids.map((id) => ({ id })) });

// Four in a row:
//   a b c d
//   e f          (the first section ends on a short row)
//   g h i j
//   k l m
const GRID = [
  cells('a', 'b', 'c', 'd', 'e', 'f'),
  cells(),
  cells('g', 'h', 'i', 'j', 'k', 'l', 'm'),
];

const go = (from: string | null, move: GridMove, pageRows?: number) =>
  moveInGrid(GRID, 4, from, move, pageRows);

describe('moving in a grid', () => {
  test('its rows are each section’s own, an empty section having none', () => {
    assert.deepEqual(gridRows(GRID, 4), [
      ['a', 'b', 'c', 'd'],
      ['e', 'f'],
      ['g', 'h', 'i', 'j'],
      ['k', 'l', 'm'],
    ]);
  });

  test('← and → go through the cells in reading order', () => {
    assert.equal(go('b', 'right'), 'c');
    assert.equal(go('b', 'left'), 'a');
    // From the end of a row to the start of the next.
    assert.equal(go('d', 'right'), 'e');
    assert.equal(go('e', 'left'), 'd');
  });

  test('← and → cross from one section into the next', () => {
    assert.equal(go('f', 'right'), 'g');
    assert.equal(go('g', 'left'), 'f');
  });

  test('↑ and ↓ keep the column', () => {
    assert.equal(go('b', 'down'), 'f');
    assert.equal(go('f', 'up'), 'b');
    assert.equal(go('h', 'down'), 'l');
  });

  test('a row too short for the column gives its last cell', () => {
    assert.equal(go('d', 'down'), 'f');
    assert.equal(go('j', 'down'), 'm');
  });

  test('↑ and ↓ cross sections, in the same column', () => {
    assert.equal(go('e', 'down'), 'g');
    assert.equal(go('f', 'down'), 'h');
    assert.equal(go('h', 'up'), 'f');
    // The row above is short: its last cell.
    assert.equal(go('j', 'up'), 'f');
  });

  test('at an edge the selection stays: nothing wraps round', () => {
    assert.equal(go('a', 'left'), 'a');
    assert.equal(go('m', 'right'), 'm');
    for (const top of ['a', 'b', 'c', 'd']) assert.equal(go(top, 'up'), top);
    for (const end of ['k', 'l', 'm']) assert.equal(go(end, 'down'), end);
  });

  test('the page keys move some rows, and stop at the ends', () => {
    assert.equal(go('b', 'page-down', 2), 'h');
    assert.equal(go('b', 'page-down'), 'l');
    assert.equal(go('l', 'page-up', 2), 'f');
    assert.equal(go('l', 'page-up'), 'b');
    assert.equal(go('d', 'page-down', 3), 'm');
    // Never fewer than one row.
    assert.equal(go('a', 'page-down', 0), 'e');
  });

  test('⌘↑ and ⌘↓ go to the first and the last cell', () => {
    assert.equal(go('h', 'first'), 'a');
    assert.equal(go('b', 'last'), 'm');
  });

  test('with nothing selected, or a cell that has gone, it starts at the first', () => {
    assert.equal(go(null, 'right'), 'b');
    assert.equal(go(null, 'down'), 'e');
    assert.equal(go('gone', 'right'), 'b');
    assert.equal(go(null, 'left'), 'a');
  });

  test('a grid with no cells has nowhere to go', () => {
    assert.equal(moveInGrid([], 4, null, 'down'), null);
    assert.equal(moveInGrid([cells(), cells()], 4, 'a', 'right'), null);
  });

  test('a number of columns that is none is read as one', () => {
    for (const columns of [0, -3, 1.5, Number.NaN]) {
      assert.equal(moveInGrid([cells('a', 'b')], columns, 'a', 'down'), 'b');
    }
  });

  test('one row, and one cell', () => {
    assert.equal(moveInGrid([cells('a', 'b', 'c')], 6, 'b', 'down'), 'b');
    assert.equal(moveInGrid([cells('a', 'b', 'c')], 6, 'b', 'right'), 'c');
    for (const move of ['left', 'right', 'up', 'down', 'last'] as const) {
      assert.equal(moveInGrid([cells('a')], 6, 'a', move), 'a');
    }
  });
});

describe('a grid’s keys', () => {
  const move = (key: string, held: Record<string, boolean> = {}) =>
    gridMoveOf({ key, ...held }, DEFAULT_MOVE_KEYS);

  test('the arrows alone move it, ← and → too', () => {
    assert.equal(move('ArrowLeft'), 'left');
    assert.equal(move('ArrowRight'), 'right');
    assert.equal(move('ArrowUp'), 'up');
    assert.equal(move('ArrowDown'), 'down');
  });

  test('with ⌥, ⇧ or ⌃ an arrow is the search field’s', () => {
    for (const held of ['altKey', 'shiftKey', 'ctrlKey']) {
      assert.equal(move('ArrowLeft', { [held]: true }), null, held);
      assert.equal(move('ArrowDown', { [held]: true }), null, held);
    }
  });

  test('⌘↑ and ⌘↓ go to the ends; ⌘← and ⌘→ stay the field’s', () => {
    assert.equal(move('ArrowUp', { metaKey: true }), 'first');
    assert.equal(move('ArrowDown', { metaKey: true }), 'last');
    assert.equal(move('ArrowLeft', { metaKey: true }), null);
    assert.equal(move('ArrowRight', { metaKey: true }), null);
  });

  test('the ⌃ keys and the page keys move as in a list', () => {
    assert.equal(move('n', { ctrlKey: true }), 'down');
    assert.equal(move('p', { ctrlKey: true }), 'up');
    // Its set is off to start with.
    assert.equal(move('j', { ctrlKey: true }), null);
    assert.equal(
      gridMoveOf({ key: 'j', ctrlKey: true }, { ctrlNP: true, ctrlJK: true }),
      'down',
    );
    assert.equal(move('PageDown'), 'page-down');
    assert.equal(move('PageUp'), 'page-up');
    assert.equal(move('a'), null);
    assert.equal(move('Enter'), null);
  });
});

describe('a grid among the views', () => {
  const view: GridView = {
    type: 'grid',
    title: 'Characters',
    columns: 4,
    search: 'main',
    keys: [{ keys: ['↵'], action: 'paste-character', label: 'Paste' }],
    sections: [{ title: 'One', cells: [{ id: 'a', title: 'A', glyph: 'a' }] }],
  };
  const pushed = stackReducer([], { type: 'push', viewId: 'v', view });

  test('its cells are replaced by a patch for cells, and only by that', () => {
    const cells = [{ cells: [{ id: 'b', title: 'B', glyph: 'b' }] }];
    const patched = applyPatch(view, {
      viewId: 'v',
      op: 'set-cells',
      payload: cells,
    });
    assert.deepEqual(patched, { ...view, sections: cells });
    // A list's rows are no cells.
    assert.equal(
      applyPatch(view, { viewId: 'v', op: 'set-items', payload: [] }),
      view,
    );
    const list: ListView = { type: 'list', title: 'Rows', sections: [] };
    assert.equal(
      applyPatch(list, { viewId: 'v', op: 'set-cells', payload: cells }),
      list,
    );
  });

  test('typing in it, or a new filter, selects the first cell again', () => {
    const at = (stack: readonly OpenView[]) => stack.at(-1)?.selectedId;
    let stack = stackReducer(pushed, { type: 'select', itemId: 'a' });
    assert.equal(at(stack), 'a');
    stack = stackReducer(stack, { type: 'query', query: 'th' });
    assert.equal(at(stack), null);
    stack = stackReducer(stack, { type: 'select', itemId: 'a' });
    stack = stackReducer(stack, { type: 'filter', filter: '2' });
    assert.equal(at(stack), null);
  });

  test('main can change what its search field and filter hold', () => {
    const [open] = stackReducer(pushed, {
      type: 'patch',
      patch: {
        viewId: 'v',
        op: 'set-search',
        payload: { query: 'heart', filter: '3' },
      },
    });
    assert.equal(open.query, 'heart');
    assert.equal(open.filter, '3');
  });
});
