// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { DURATIONS, durationBucket } from '../../../shared/usage/buckets';

describe('how long a run took, as a range', () => {
  test('each range starts where the one before ends', () => {
    const cases: [ms: number, range: string][] = [
      [0, '<1s'],
      [1, '<1s'],
      [999, '<1s'],
      [1_000, '1-5s'],
      [4_999, '1-5s'],
      [5_000, '5-30s'],
      [29_999, '5-30s'],
      [30_000, '30s-2m'],
      [119_999, '30s-2m'],
      [120_000, '2-10m'],
      [599_999, '2-10m'],
      [600_000, '10m+'],
      [86_400_000, '10m+'],
      [Number.MAX_SAFE_INTEGER, '10m+'],
      [Number.POSITIVE_INFINITY, '10m+'],
    ];
    for (const [ms, range] of cases) assert.equal(durationBucket(ms), range);
  });

  test('a time that makes no sense counts as the shortest', () => {
    for (const ms of [-1, -60_000, Number.NaN, Number.NEGATIVE_INFINITY]) {
      assert.equal(durationBucket(ms), '<1s');
    }
    assert.equal(durationBucket(undefined as unknown as number), '<1s');
    assert.equal(durationBucket('90000' as unknown as number), '<1s');
  });

  test('the answer is always one of the ranges, each of them reached', () => {
    const seen = new Set<string>();
    for (let ms = 0; ms < 700_000; ms += 499) seen.add(durationBucket(ms));
    assert.deepEqual([...seen], [...DURATIONS]);
  });
});
