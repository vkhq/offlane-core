// Where a thing comes to rest: snapped to a page's edges and middles and to
// the targets a tool gives, on each axis on its own, only when near enough;
// resized about the corner across from the grip, its shape kept, on the
// page and never too small; found over a target; and fitted into a field or
// onto a line.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { Box } from '../../../shared/pdf/jobs';
import {
  FIELD_INSET,
  LINE_REACH,
  type SnapTarget,
  fitTo,
  snapMove,
  snapResize,
  MAX_TARGETS,
  targetAt,
  usableTargets,
} from '../../../shared/pdf/snap';

const size: [number, number] = [600, 800];

function near(actual: readonly number[], expected: readonly number[]) {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, i) =>
    assert.ok(
      Math.abs(value - expected[i]) < 0.01,
      `[${i}]: ${value} is not ${expected[i]} (${actual.join(', ')})`,
    ),
  );
}

const field: SnapTarget = { kind: 'field', box: [100, 500, 200, 40] };
const small: SnapTarget = { kind: 'field', box: [120, 505, 50, 20] };
const line: SnapTarget = { kind: 'line', box: [50, 700, 300, 1] };

describe('moving', () => {
  test('a side near a page’s edge snaps to it, with a guide', () => {
    const { box, guides } = snapMove([3, 100, 50, 20], size, [], 5, true);
    near(box, [0, 100, 50, 20]);
    assert.deepEqual(guides, [{ axis: 'x', at: 0, from: 0, to: 800 }]);
  });

  test('not when it is further than near', () => {
    const { box, guides } = snapMove([8, 100, 50, 20], size, [], 5, true);
    near(box, [8, 100, 50, 20]);
    assert.deepEqual(guides, []);
  });

  test('its middle to the page’s middle, each way on its own', () => {
    const { box, guides } = snapMove([272, 383, 60, 30], size, [], 5, true);
    near(box, [270, 385, 60, 30]);
    assert.deepEqual(
      guides.map(({ axis, at }) => [axis, at]),
      [
        ['x', 300],
        ['y', 400],
      ],
    );
  });

  test('to a target’s edges, its guide reaching both', () => {
    const { box, guides } = snapMove(
      [103, 543, 50, 20],
      size,
      [field],
      5,
      true,
    );
    near(box, [100, 540, 50, 20]);
    assert.deepEqual(guides[0], { axis: 'x', at: 100, from: 500, to: 560 });
    assert.equal(guides[1].axis, 'y');
    assert.equal(guides[1].at, 540);
  });

  test('not at all when near is 0, as with ⌘ held', () => {
    const { box, guides } = snapMove([1, 1, 50, 20], size, [field], 0, true);
    near(box, [1, 1, 50, 20]);
    assert.deepEqual(guides, []);
  });

  test('off the page, it is brought back onto it', () => {
    const { box } = snapMove([-20, 790, 50, 20], size, [], 5, true);
    near(box, [0, 780, 50, 20]);
  });

  test('the same snap at every zoom, as near is given in points', () => {
    for (const scale of [0.25, 0.5, 1, 2, 4]) {
      const points = 6 / scale;
      // Four pixels from the edge snaps; eight doesn't.
      near(
        snapMove([4 / scale, 300, 10, 10], size, [], points, true).box,
        [0, 300, 10, 10],
      );
      near(snapMove([8 / scale, 300, 10, 10], size, [], points, true).box, [
        8 / scale,
        300,
        10,
        10,
      ]);
    }
  });
});

describe('resizing', () => {
  const start: Box = [100, 100, 100, 50];

  test('the corner across from the grip stays, and the shape is kept', () => {
    near(
      snapResize(start, 'se', [20, 0], size, [], 0, true, 4).box,
      [100, 100, 120, 60],
    );
    near(
      snapResize(start, 'nw', [-20, -20], size, [], 0, true, 4).box,
      [60, 80, 140, 70],
    );
    near(
      snapResize(start, 'ne', [10, 0], size, [], 0, true, 4).box,
      [100, 95, 110, 55],
    );
    near(
      snapResize(start, 'sw', [-10, 0], size, [], 0, true, 4).box,
      [90, 100, 110, 55],
    );
  });

  test('never past the page, nor smaller than the least', () => {
    near(
      snapResize(start, 'se', [1_000, 0], size, [], 0, true, 4).box,
      [100, 100, 500, 250],
    );
    near(
      snapResize(start, 'se', [-1_000, -1_000], size, [], 0, true, 4).box,
      [100, 100, 8, 4],
    );
    near(
      snapResize(start, 'nw', [-1_000, 0], size, [], 0, false, 4).box,
      [0, 100, 200, 50],
    );
  });

  test('a moving edge snaps, and the shape follows it', () => {
    const free = snapResize(start, 'se', [98, 0], size, [], 5, false, 4);
    near(free.box, [100, 100, 200, 50]);
    assert.deepEqual(
      free.guides.map(({ axis, at }) => [axis, at]),
      [['x', 300]],
    );
    const kept = snapResize(start, 'se', [98, 0], size, [], 5, true, 4);
    near(kept.box, [100, 100, 200, 100]);
    assert.deepEqual(
      kept.guides.map(({ axis, at }) => [axis, at]),
      [['x', 300]],
    );
  });

  test('a line met the other way doesn’t hold back a larger pull', () => {
    // Pulled 35 across, the bottom passes 2 from a line: it grows by 35,
    // and doesn't stop where the bottom met the line.
    const line: SnapTarget = { kind: 'line', box: [0, 150, 600, 1] };
    const { box } = snapResize(
      start,
      'se',
      [35, 0.3],
      size,
      [line],
      5,
      true,
      4,
    );
    assert.ok(box[2] > 130, box.join());
    assert.ok(Math.abs(box[2] / box[3] - 2) < 1e-6);
  });

  test('a box may be pulled by a side, changing its shape', () => {
    near(
      snapResize(start, 'e', [50, 30], size, [], 0, false, 4).box,
      [100, 100, 150, 50],
    );
    near(
      snapResize(start, 'n', [0, -30], size, [], 0, false, 4).box,
      [100, 70, 100, 80],
    );
    near(
      snapResize(start, 'w', [500, 0], size, [], 0, false, 4).box,
      [196, 100, 4, 50],
    );
  });
});

describe('targets', () => {
  const targets = [field, small, line];

  test('the smaller of two that hold the point', () => {
    assert.equal(targetAt([150, 520], targets, 5), small);
    assert.equal(targetAt([250, 520], targets, 5), field);
  });

  test('a line reaches up above it, where what sits on it goes', () => {
    assert.equal(targetAt([100, 700 - LINE_REACH + 1], targets, 0), line);
    assert.equal(targetAt([100, 700 - LINE_REACH - 10], targets, 5), null);
  });

  test('near enough, or not', () => {
    assert.equal(targetAt([303, 520], targets, 5), field);
    assert.equal(targetAt([303, 520], targets, 2), null);
    assert.equal(targetAt([400, 100], targets, 5), null);
    assert.equal(targetAt([0, 0], [], 5), null);
  });
});

describe('fitting', () => {
  test('into a field: as large as fits inside it, in its middle', () => {
    const box = fitTo([150, 50], field, size, true);
    near(box, [146, 500 + FIELD_INSET, 108, 36]);
    near(fitTo([150, 50], field, size, false), [100, 500, 200, 40]);
  });

  test('onto a line: its bottom on the line, no wider than it', () => {
    near(fitTo([150, 50], line, size, true), [52, 651, 150, 50]);
    const short: SnapTarget = { kind: 'line', box: [50, 700, 60, 1] };
    const box = fitTo([150, 50], short, size, true);
    near(box, [52, 701 - 50 * (58 / 150), 58, 50 * (58 / 150)]);
  });

  test('kept on the page', () => {
    const edge: SnapTarget = { kind: 'field', box: [580, 10, 100, 40] };
    near(fitTo([10, 10], edge, size, true), [564, 12, 36, 36]);
  });
});

describe('targets a hostile PDF could give', () => {
  test('boxes that aren’t numbers are passed over, not snapped to', () => {
    const bad = [
      { kind: 'field', box: [Number.NaN, 0, 10, 10] },
      { kind: 'line', box: [0, Number.POSITIVE_INFINITY, 10, 1] },
      { kind: 'field', box: [5, 5, -10, 10] },
      { kind: 'field', box: [5, 5, 10] },
      { kind: 'script', box: [5, 5, 10, 10] },
      { kind: 'field', box: null },
      null,
    ] as unknown as SnapTarget[];
    assert.deepEqual(usableTargets(bad), []);
    const { box, guides } = snapMove([250, 250, 20, 20], size, bad, 5, true);
    near(box, [250, 250, 20, 20]);
    assert.deepEqual(guides, []);
    assert.equal(targetAt([5, 5], bad, 5), null);
  });

  test('no more than a page’s worth are looked at', () => {
    const many: SnapTarget[] = Array.from(
      { length: MAX_TARGETS * 4 },
      (_, i) => ({
        kind: 'field',
        box: [i % 500, i % 700, 10, 10],
      }),
    );
    assert.equal(usableTargets(many).length, MAX_TARGETS);
    assert.equal(usableTargets([field, line]).length, 2);
  });
});
