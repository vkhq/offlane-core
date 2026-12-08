// SPDX-License-Identifier: GPL-3.0-or-later
// The ring the Activity Board's history is kept in: it never holds more
// than it was made for, the oldest going first.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Ring } from '../../../shared/system/ring';

test('a ring holds the latest, the oldest first', () => {
  const ring = new Ring<number>(3);
  assert.deepEqual(ring.toArray(), []);
  assert.equal(ring.latest(), undefined);
  ring.push(1);
  ring.push(2);
  assert.deepEqual(ring.toArray(), [1, 2]);
  ring.push(3);
  ring.push(4);
  ring.push(5);
  assert.deepEqual(ring.toArray(), [3, 4, 5]);
  assert.equal(ring.size, 3);
  assert.equal(ring.latest(), 5);
});

test('a full ring goes round many times and stays the same size', () => {
  const ring = new Ring<number>(1440);
  for (let n = 0; n < 10_000; n++) ring.push(n);
  assert.equal(ring.size, 1440);
  const all = ring.toArray();
  assert.equal(all[0], 10_000 - 1440);
  assert.equal(all.at(-1), 9999);
});

test('the oldest can be let go of while they are too old', () => {
  const ring = new Ring<number>(4);
  for (const n of [1, 2, 3, 4, 5, 6]) ring.push(n);
  assert.equal(
    ring.dropWhile((n) => n < 5),
    2,
  );
  assert.deepEqual(ring.toArray(), [5, 6]);
  ring.push(7);
  assert.deepEqual(ring.toArray(), [5, 6, 7]);
  assert.equal(
    ring.dropWhile(() => true),
    3,
  );
  assert.deepEqual(ring.toArray(), []);
  assert.equal(ring.latest(), undefined);
  ring.push(8);
  assert.deepEqual(ring.toArray(), [8]);
});

test('cleared, it holds nothing', () => {
  const ring = new Ring<string>(2);
  ring.push('a');
  ring.push('b');
  ring.clear();
  assert.equal(ring.size, 0);
  assert.deepEqual(ring.toArray(), []);
  ring.push('c');
  assert.deepEqual(ring.toArray(), ['c']);
});

test('a ring holds at least one', () => {
  assert.throws(() => new Ring(0));
  assert.throws(() => new Ring(1.5));
});
