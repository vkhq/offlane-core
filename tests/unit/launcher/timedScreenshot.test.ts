// SPDX-License-Identifier: GPL-3.0-or-later
// Screenshot in 5 Seconds: the wait is read from the phrase and kept within
// a minute, the picture is named as macOS names its own, and nothing is
// taken until the row is run. Nothing is captured here.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import {
  screencaptureArgs,
  screenshotName,
  screenshotTitle,
  screenshotWait,
} from '../../../shared/system/timedScreenshot';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { timedScreenshotFeature } from '../../../src/launcher/system/timedScreenshot';

describe('the wait', () => {
  test('as typed within a minute, else five seconds', () => {
    assert.equal(screenshotWait(undefined), 5);
    assert.equal(screenshotWait(1), 1);
    assert.equal(screenshotWait(60), 60);
    assert.equal(screenshotWait(61), 5);
    assert.equal(screenshotWait(0), 5);
    assert.equal(screenshotTitle(1), 'Screenshot in 1 Second');
    assert.equal(screenshotTitle(10), 'Screenshot in 10 Seconds');
  });

  test('named as macOS names its own, and passed whole', () => {
    const at = new Date(2026, 11, 3, 9, 4, 5);
    assert.equal(screenshotName(at), 'Screenshot 2026-12-03 at 09.04.05.png');
    assert.equal(
      screenshotName(at, 2),
      'Screenshot 2026-12-03 at 09.04.05 (2).png',
    );
    assert.deepEqual(screencaptureArgs(3, '/a/-b c.png'), [
      '-T',
      '3',
      '-t',
      'png',
      '/a/-b c.png',
    ]);
    assert.deepEqual(screencaptureArgs(600, '/a.png').slice(0, 2), ['-T', '5']);
    assert.throws(() => screencaptureArgs(3, '-x'));
  });
});

describe('the row', () => {
  for (const [typed, wait] of [
    ['screenshot in 10s', 10],
    ['screenshot in 3 seconds', 3],
    ['timed screenshot', 5],
    ['screencapture -T 2', 2],
    ['screenshot in 90 seconds', 5],
  ] as const) {
    test(`“${typed}” waits ${wait} s, once run`, async () => {
      const match = readPhrase(CARDS, typed);
      assert.equal(match?.card, 'timed-screenshot');
      const taken: number[] = [];
      const feature = timedScreenshotFeature({
        capture: async (seconds) => {
          taken.push(seconds);
          return { kind: 'done', hide: true };
        },
      });
      const [row] = feature.rows(match);
      assert.equal(row.title, screenshotTitle(wait));
      assert.deepEqual(taken, []);
      await feature.run({ action: 'run' } as PhraseRun, match, row);
      assert.deepEqual(taken, [wait]);
    });
  }

  test('a screenshot asked for now is left to the others', () => {
    assert.notEqual(readPhrase(CARDS, 'screenshot')?.card, 'timed-screenshot');
  });
});
