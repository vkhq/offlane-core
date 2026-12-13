// SPDX-License-Identifier: GPL-3.0-or-later
// The pure parts of the views a live command shows: the dial on a row, the
// heat map's layout and moves, the order held still while the person acts,
// and a grid's look for each choice of its filter.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkStop,
  commandAt,
  dialMoveOf,
  MAX_STOPS,
  moveDial,
  stopOf,
} from '../../../shared/launcher/dial';
import {
  clampHeat,
  joinSmall,
  layoutMap,
  type MapBlock,
  moveInMap,
} from '../../../shared/launcher/heatMap';
import {
  HOLD_ORDER_MS,
  keepOrder,
  OrderHold,
} from '../../../shared/launcher/holdOrder';
import type { Dial } from '../../../shared/launcher/types';
import { type GridCell, lookOf } from '../../../shared/launcher/views';

const DIAL: Dial = {
  stops: [
    { label: '1h', title: 'For 1 Hour', note: 'Until 13:00', command: 'a' },
    { label: '2h', title: 'For 2 Hours', note: 'Until 14:00' },
    { label: '∞', title: 'For Eternity', note: 'Until you stop it' },
  ],
  at: 1,
};

describe('a dial', () => {
  const end = { length: 9, selectionStart: 9, selectionEnd: 9 };

  test('← and → move it only with the caret at the end and nothing selected', () => {
    assert.equal(dialMoveOf({ key: 'ArrowLeft' }, end), -1);
    assert.equal(dialMoveOf({ key: 'ArrowRight' }, end), 1);
    assert.equal(
      dialMoveOf(
        { key: 'ArrowLeft' },
        { length: 9, selectionStart: 4, selectionEnd: 4 },
      ),
      null,
    );
    assert.equal(
      dialMoveOf(
        { key: 'ArrowRight' },
        { length: 9, selectionStart: 0, selectionEnd: 9 },
      ),
      null,
    );
    assert.equal(dialMoveOf({ key: 'ArrowUp' }, end), null);
  });

  test('with ⌥, ⌘, ⇧ or ⌃ the arrows keep their meaning in the field', () => {
    for (const held of ['altKey', 'metaKey', 'shiftKey', 'ctrlKey']) {
      assert.equal(dialMoveOf({ key: 'ArrowLeft', [held]: true }, end), null);
    }
  });

  test('moves one stop, and never past either end', () => {
    assert.equal(moveDial(DIAL, 1, 1), 2);
    assert.equal(moveDial(DIAL, 2, 1), 2);
    assert.equal(moveDial(DIAL, 0, -1), 0);
    assert.equal(moveDial({ stops: [], at: 0 }, 0, 1), 0);
  });

  test('a stop from a face is a place it could have, or refused', () => {
    assert.equal(checkStop(undefined), undefined);
    assert.equal(checkStop(0), 0);
    assert.equal(checkStop(MAX_STOPS - 1), MAX_STOPS - 1);
    for (const bad of [-1, MAX_STOPS, 1.5, '1', null, Number.NaN, {}]) {
      assert.equal(checkStop(bad), null, String(bad));
    }
  });

  test('the stop run is the one named, else the dial’s own', () => {
    assert.equal(stopOf(DIAL)?.label, '2h');
    assert.equal(stopOf(DIAL, 2)?.label, '∞');
    assert.equal(stopOf(DIAL, 3), null);
  });

  test('a stop’s command stands in for the row’s', () => {
    const item = { dial: DIAL, command: 'b' };
    assert.equal(commandAt(item, 0), 'a');
    assert.equal(commandAt(item, 1), 'b');
    assert.equal(commandAt({ command: 'c' }, 0), 'c');
  });
});

const cell = (id: string, weight: number, heat = 0): GridCell => ({
  id,
  title: id,
  glyph: id.slice(0, 1),
  block: { weight, heat, lines: [id] },
});

const area = ({ width, height }: MapBlock) => width * height;

describe('a heat map', () => {
  const cells = [
    cell('a', 6),
    cell('b', 6),
    cell('c', 4),
    cell('d', 3),
    cell('e', 2),
    cell('f', 2),
    cell('g', 1),
  ];
  const layout = layoutMap(cells, 600, 400);

  test('each block’s area is its share of the whole, inside the map', () => {
    assert.equal(layout.length, cells.length);
    const total = 24;
    for (const block of layout) {
      const weight = cells.find(({ id }) => id === block.id)?.block?.weight;
      assert.ok(
        Math.abs(area(block) - ((weight ?? 0) / total) * 600 * 400) < 1e-6,
      );
      assert.ok(block.x >= -1e-9 && block.y >= -1e-9);
      assert.ok(block.x + block.width <= 600 + 1e-6);
      assert.ok(block.y + block.height <= 400 + 1e-6);
    }
  });

  test('no two blocks overlap', () => {
    for (const one of layout) {
      for (const other of layout) {
        if (one === other) continue;
        const across =
          Math.min(one.x + one.width, other.x + other.width) -
          Math.max(one.x, other.x);
        const down =
          Math.min(one.y + one.height, other.y + other.height) -
          Math.max(one.y, other.y);
        assert.ok(across <= 1e-6 || down <= 1e-6, `${one.id} ${other.id}`);
      }
    }
  });

  test('the heaviest comes first, equal ones as given, and the shapes are near square', () => {
    assert.deepEqual(
      layout.map(({ id }) => id),
      ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
    );
    for (const block of layout) {
      const ratio =
        Math.max(block.width, block.height) /
        Math.min(block.width, block.height);
      assert.ok(ratio < 4, `${block.id} is ${ratio} to 1`);
    }
  });

  test('cells with nothing to weigh are left out, and no size gives nothing', () => {
    const odd = [
      cell('a', 1),
      { id: 'b', title: 'b' },
      cell('c', 0),
      cell('d', Number.NaN),
      cell('e', -2),
    ];
    assert.deepEqual(
      layoutMap(odd, 10, 10).map(({ id }) => id),
      ['a'],
    );
    assert.deepEqual(layoutMap(cells, 0, 10), []);
    assert.deepEqual(layoutMap([], 10, 10), []);
  });

  test('a lone block fills the map', () => {
    assert.deepEqual(layoutMap([cell('a', 3)], 8, 5), [
      { id: 'a', x: 0, y: 0, width: 8, height: 5 },
    ]);
  });

  /** Four blocks in a square: a b over c d. */
  const square: MapBlock[] = [
    { id: 'a', x: 0, y: 0, width: 5, height: 5 },
    { id: 'b', x: 5, y: 0, width: 5, height: 5 },
    { id: 'c', x: 0, y: 5, width: 5, height: 5 },
    { id: 'd', x: 5, y: 5, width: 5, height: 5 },
  ];

  test('the arrows go to the block beside on screen, and stop at the edge', () => {
    assert.equal(moveInMap(square, 'a', 'right'), 'b');
    assert.equal(moveInMap(square, 'a', 'down'), 'c');
    assert.equal(moveInMap(square, 'd', 'left'), 'c');
    assert.equal(moveInMap(square, 'd', 'up'), 'b');
    assert.equal(moveInMap(square, 'b', 'right'), 'b');
    assert.equal(moveInMap(square, 'a', 'up'), 'a');
    assert.equal(moveInMap(square, 'c', 'page-up'), 'a');
  });

  test('of the blocks beside, the one sharing the most edge', () => {
    const tall: MapBlock[] = [
      { id: 'big', x: 0, y: 0, width: 6, height: 10 },
      { id: 'top', x: 6, y: 0, width: 4, height: 3 },
      { id: 'low', x: 6, y: 3, width: 4, height: 7 },
    ];
    assert.equal(moveInMap(tall, 'big', 'right'), 'low');
    assert.equal(moveInMap(tall, 'top', 'left'), 'big');
    assert.equal(moveInMap(tall, 'top', 'down'), 'low');
  });

  test('⌘↑ and ⌘↓ go to the largest and the smallest; none selected starts at the largest', () => {
    assert.equal(moveInMap(layout, 'd', 'first'), 'a');
    assert.equal(moveInMap(layout, 'a', 'last'), 'g');
    assert.equal(moveInMap(square, null, 'right'), 'b');
    assert.equal(moveInMap(square, 'gone', 'down'), 'c');
    assert.equal(moveInMap([], 'a', 'down'), null);
  });

  test('blocks too small to read are joined into one, last', () => {
    const many = [
      cell('a', 100, 0.5),
      cell('b', 1, 1),
      cell('c', 1, 0),
      cell('d', 50),
    ];
    const joined = joinSmall(many, (small) => ({
      id: 'others',
      title: 'Others',
      glyph: '…',
      block: { weight: 0, heat: 0, lines: [`${small.length} more`] },
    }));
    assert.deepEqual(
      joined.map(({ id }) => id),
      ['a', 'd', 'others'],
    );
    assert.deepEqual(joined.at(-1)?.block, {
      weight: 2,
      heat: 0.5,
      lines: ['2 more'],
    });
    // A face that doesn't draw maps still has something to show.
    assert.equal(joined.at(-1)?.glyph, '…');
  });

  test('one small block alone is left as it is', () => {
    const few = [cell('a', 100), cell('b', 1)];
    assert.deepEqual(
      joinSmall(few, () => ({ id: 'x', title: 'x' })).map(({ id }) => id),
      ['a', 'b'],
    );
  });

  test('a heat is drawn between 0 and 1', () => {
    assert.equal(clampHeat(2), 1);
    assert.equal(clampHeat(-1), 0);
    assert.equal(clampHeat(Number.NaN), 0);
    assert.equal(clampHeat(0.3), 0.3);
  });
});

describe('the order held still', () => {
  const rows = (...ids: string[]) => ids.map((id) => ({ id }));
  const ids = (list: { id: string }[]) => list.map(({ id }) => id);

  test('after a key, rows keep their places; gone ones go, new ones come last', () => {
    let now = 0;
    const hold = new OrderHold(() => now);
    assert.deepEqual(ids(hold.order(rows('a', 'b', 'c'))), ['a', 'b', 'c']);
    hold.key();
    now += 1000;
    assert.deepEqual(ids(hold.order(rows('c', 'd', 'a'))), ['a', 'c', 'd']);
    now += 1000;
    assert.deepEqual(ids(hold.order(rows('d', 'c', 'a'))), ['a', 'c', 'd']);
  });

  test('once the hold is over, the reading’s own order', () => {
    let now = 0;
    const hold = new OrderHold(() => now);
    hold.order(rows('a', 'b'));
    hold.key();
    now += HOLD_ORDER_MS - 1;
    assert.ok(hold.holding());
    assert.deepEqual(ids(hold.order(rows('b', 'a'))), ['a', 'b']);
    now += 1;
    assert.ok(!hold.holding());
    assert.deepEqual(ids(hold.order(rows('b', 'a'))), ['b', 'a']);
  });

  test('without a key, nothing is held; closing forgets', () => {
    let now = 0;
    const hold = new OrderHold(() => now);
    hold.order(rows('a', 'b'));
    assert.deepEqual(ids(hold.order(rows('b', 'a'))), ['b', 'a']);
    hold.key();
    hold.clear();
    assert.ok(!hold.holding());
    now += 1;
    assert.deepEqual(ids(hold.order(rows('a', 'b'))), ['a', 'b']);
  });

  test('keepOrder keeps given order among new rows', () => {
    assert.deepEqual(ids(keepOrder(rows('x', 'b', 'y', 'a'), ['a', 'b'])), [
      'a',
      'b',
      'x',
      'y',
    ]);
  });
});

describe('a grid’s look', () => {
  test('a filter’s own look and columns, else the grid’s, else cells', () => {
    const view = {
      columns: 1,
      look: 'map' as const,
      looks: { list: { look: 'bars' as const, columns: 1 } },
    };
    assert.deepEqual(lookOf(view, 'list'), { look: 'bars', columns: 1 });
    assert.deepEqual(lookOf(view, 'map'), { look: 'map', columns: 1 });
    assert.deepEqual(lookOf(view), { look: 'map', columns: 1 });
    assert.deepEqual(lookOf({ columns: 3 }, 'toString'), {
      look: 'cells',
      columns: 3,
    });
  });
});
