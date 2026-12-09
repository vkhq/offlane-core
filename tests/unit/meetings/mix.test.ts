// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  bytesOf,
  MEETING_GAP_MOST_MS,
  MEETING_LAG_MS,
  MeetingMixer,
  samplesOf,
  SpeechRate,
} from '../../../shared/meetings/mix';

const RATE = 16_000;
const both = () => new MeetingMixer(RATE, ['microphone', 'system']);
const filled = (count: number, value: number) =>
  new Int16Array(count).fill(value);

/** Every sample a mixer gave, joined. */
function joined(parts: Int16Array[]): number[] {
  return parts.flatMap((part) => [...part]);
}

describe('two streams mixed by where each piece starts', () => {
  test('nothing is mixed until both streams have reached a point', () => {
    const mixer = both();
    const first = mixer.push('microphone', 0, filled(100, 10));
    assert.equal(first.mixed.length, 0);
    const second = mixer.push('system', 0, filled(60, 5));
    assert.deepEqual([...second.mixed], new Array(60).fill(15));
    const third = mixer.push('system', 60, filled(40, 1));
    assert.deepEqual([...third.mixed], new Array(40).fill(11));
    assert.equal(mixer.mixed, 100);
  });

  test('pieces that arrive out of step still meet on the timeline', () => {
    const mixer = both();
    const out: Int16Array[] = [];
    // The system's second piece comes before the microphone's first.
    out.push(mixer.push('system', 0, filled(50, 2)).mixed);
    out.push(mixer.push('system', 50, filled(50, 3)).mixed);
    out.push(mixer.push('microphone', 0, filled(100, 100)).mixed);
    assert.deepEqual(joined(out), [
      ...new Array(50).fill(102),
      ...new Array(50).fill(103),
    ]);
  });

  test('a gap before a piece is silence, placed where the stamp says', () => {
    const mixer = both();
    mixer.push('system', 0, filled(300, 0));
    const step = mixer.push('microphone', 200, filled(100, 7));
    // The 200 missed samples are silent; the piece starts at 200.
    assert.deepEqual(joined([step.mixed]), [
      ...new Array(200).fill(0),
      ...new Array(100).fill(7),
    ]);
    assert.deepEqual(
      step.placed.map(({ source, start, samples }) => [
        source,
        start,
        samples.length,
      ]),
      [['microphone', 0, 300]],
    );
  });

  test('what was placed already is passed over, not mixed twice', () => {
    const mixer = both();
    mixer.push('system', 0, filled(200, 1));
    mixer.push('microphone', 0, filled(100, 10));
    // Starts 50 samples back: only its last 50 are new.
    const step = mixer.push('microphone', 50, filled(100, 20));
    assert.deepEqual([...step.mixed], new Array(50).fill(21));
    assert.equal(step.placed[0].start, 100);
    assert.equal(step.placed[0].samples.length, 50);
    // A piece wholly behind adds nothing.
    const again = mixer.push('microphone', 0, filled(150, 99));
    assert.equal(again.mixed.length, 0);
    assert.equal(again.placed.length, 0);
  });

  test('a stream far behind is taken as silent, so the take never waits long', () => {
    const mixer = both();
    const lag = (MEETING_LAG_MS / 1000) * RATE;
    const step = mixer.push('microphone', 0, filled(lag + 500, 4));
    // The system is silent up to the lag behind the microphone.
    assert.equal(step.mixed.length, 500);
    assert.ok(step.mixed.every((sample) => sample === 4));
    assert.deepEqual(
      step.placed.map(({ source, start, samples }) => [
        source,
        start,
        samples.length,
      ]),
      [
        ['microphone', 0, lag + 500],
        ['system', 0, 500],
      ],
    );
    // What the system sends for that stretch now comes too late.
    const late = mixer.push('system', 0, filled(500, 9));
    assert.equal(late.mixed.length, 0);
  });

  test('the end mixes the rest, the shorter stream silent to the end', () => {
    const mixer = both();
    mixer.push('microphone', 0, filled(100, 3));
    mixer.push('system', 0, filled(40, 2));
    const end = mixer.end();
    assert.deepEqual(joined([end.mixed]), new Array(60).fill(3));
    assert.equal(mixer.mixed, 100);
  });

  test('loud streams together are clipped, never wrapped round', () => {
    const mixer = both();
    mixer.push('microphone', 0, Int16Array.from([30000, -30000]));
    const step = mixer.push('system', 0, Int16Array.from([30000, -30000]));
    assert.deepEqual([...step.mixed], [32767, -32768]);
  });

  test('one stream alone is the take as it is', () => {
    const mixer = new MeetingMixer(RATE, ['microphone']);
    const step = mixer.push('microphone', 0, Int16Array.from([1, 2, 3]));
    assert.deepEqual([...step.mixed], [1, 2, 3]);
  });

  test('a stream not recorded, a bad stamp or a wild gap is refused', () => {
    const mixer = new MeetingMixer(RATE, ['microphone']);
    assert.throws(
      () => mixer.push('system', 0, filled(1, 0)),
      /Invalid recording/,
    );
    for (const at of [-1, 1.5, Number.NaN, 2 ** 60]) {
      assert.throws(
        () => mixer.push('microphone', at, filled(1, 0)),
        /Invalid recording/,
        String(at),
      );
    }
    const wild = (MEETING_GAP_MOST_MS / 1000) * RATE + 1;
    assert.throws(
      () => mixer.push('microphone', wild, filled(1, 0)),
      /Invalid recording/,
    );
    for (const rate of [8000, 44_100.5, 200_000]) {
      assert.throws(() => new MeetingMixer(rate, ['microphone']));
    }
    assert.throws(() => new MeetingMixer(RATE, []));
  });
});

describe('a stream brought down to what the speech engines hear', () => {
  test('48 kHz gives a third as many samples, each the average', () => {
    const rate = new SpeechRate(48_000);
    const out = [
      ...rate.push(Int16Array.from([3, 6, 9, 30])),
      ...rate.push(Int16Array.from([60, 90])),
    ];
    assert.deepEqual(out, [6, 60]);
  });

  test('an uneven rate keeps time over a long stretch', () => {
    const rate = new SpeechRate(44_100);
    let given = 0;
    for (let piece = 0; piece < 100; piece += 1) {
      given += rate.push(new Int16Array(441)).length;
    }
    // A second of 44.1 kHz is a second at 16 kHz.
    assert.equal(given, 16_000);
  });

  test('16 kHz is given as it is', () => {
    const samples = Int16Array.from([1, 2, 3]);
    assert.equal(new SpeechRate(16_000).push(samples), samples);
  });
});

describe('samples as bytes', () => {
  test('a round trip keeps every sample', () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768]);
    assert.deepEqual([...samplesOf(bytesOf(samples))], [...samples]);
  });

  test('a piece cut mid-sample is refused', () => {
    assert.throws(() => samplesOf(new Uint8Array(3)), /Invalid recording/);
  });
});
