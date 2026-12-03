import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  affinityKeys,
  AFFINITY_HALF_LIFE,
  bump,
  type Entry,
  FRECENCY_HALF_LIFE,
  isEntry,
  MAX_ENTRIES,
  prune,
  valueAt,
} from '../../shared/launcher/frecency';

const DAY = 24 * 60 * 60 * 1000;
const t0 = Date.UTC(2026, 10, 1);

/** Close enough for floating point. */
const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

describe('valueAt', () => {
  test('a score halves after 7 days, and quarters after 14', () => {
    const entry: Entry = [8, t0];
    near(valueAt(entry, t0), 8);
    near(valueAt(entry, t0 + 7 * DAY), 4);
    near(valueAt(entry, t0 + 14 * DAY), 2);
  });

  test('affinity halves after 14 days', () => {
    near(valueAt([8, t0], t0 + 14 * DAY, AFFINITY_HALF_LIFE), 4);
  });

  test('a time in the future counts as now', () => {
    near(valueAt([3, t0 + DAY], t0), 3);
  });
});

describe('bump', () => {
  test('the first use scores its weight', () => {
    assert.deepEqual(bump(undefined, t0), [1, t0]);
    assert.deepEqual(bump(undefined, t0, 0.7), [0.7, t0]);
  });

  test('a use adds its weight to the decayed score, at the new time', () => {
    const [score, time] = bump([4, t0], t0 + FRECENCY_HALF_LIFE);
    near(score, 3); // 4 halved, plus 1
    assert.equal(time, t0 + FRECENCY_HALF_LIFE);
  });

  test('uses at the same moment add up', () => {
    let entry: Entry | undefined;
    for (let i = 0; i < 5; i++) entry = bump(entry, t0);
    assert.deepEqual(entry, [5, t0]);
  });
});

describe('prune', () => {
  test('drops entries worth under 0.01', () => {
    const table = {
      fresh: [1, t0] as Entry,
      // 1 halved 7 times ≈ 0.0078, after 49 days.
      stale: [1, t0 - 49 * DAY] as Entry,
    };
    assert.deepEqual(Object.keys(prune(table, t0)), ['fresh']);
  });

  test('keeps at most 2,000 entries, the most valuable', () => {
    const table: Record<string, Entry> = {};
    for (let i = 0; i < MAX_ENTRIES + 500; i++)
      table[`item:${i}`] = [i + 1, t0];
    const kept = prune(table, t0);
    assert.equal(Object.keys(kept).length, MAX_ENTRIES);
    // The 500 lowest scores (items 0–499) are the ones that go.
    assert.ok(!('item:499' in kept));
    assert.ok('item:500' in kept);
    assert.ok(`item:${MAX_ENTRIES + 499}` in kept);
  });

  test('leaves the table it was given as it was', () => {
    const table = { a: [1, t0 - 100 * DAY] as Entry };
    prune(table, t0);
    assert.ok('a' in table);
  });
});

describe('affinityKeys', () => {
  test('the first 1 to 4 characters of the normalised query', () => {
    assert.deepEqual(affinityKeys('Compress'), ['c', 'co', 'com', 'comp']);
    assert.deepEqual(affinityKeys('  GIF '), ['g', 'gi', 'gif']);
    assert.deepEqual(affinityKeys('Résumé'), ['r', 're', 'res', 'resu']);
  });

  test('an empty query has none', () => {
    assert.deepEqual(affinityKeys(''), []);
    assert.deepEqual(affinityKeys('   '), []);
  });
});

describe('isEntry', () => {
  test('accepts [score, time] and refuses anything else', () => {
    assert.ok(isEntry([1, t0]));
    for (const bad of [
      [1],
      [1, 2, 3],
      ['1', t0],
      [NaN, t0],
      [-1, t0],
      null,
      {},
    ]) {
      assert.ok(!isEntry(bad), JSON.stringify(bad));
    }
  });
});
