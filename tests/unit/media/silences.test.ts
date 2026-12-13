// SPDX-License-Identifier: GPL-3.0-or-later
// Cut Silences' decisions: finding pauses by loudness in quiet speech, in a
// noisy room and not in music; shortening them to the pause left; "um" and
// "uh" from Whisper's words, and never from macOS's engine; and what is
// said about it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { EngineOffer } from '../../../shared/engines';
import {
  BLIP,
  FILLERS_NEED_WHISPER,
  LoudnessMeter,
  MAX_CUTS,
  decibels,
  fillerEngine,
  fillerIndexes,
  fillerPrompt,
  findPauses,
  gapsOf,
  lengthWords,
  limitCuts,
  pauseCuts,
  pauseSettings,
  planSilences,
  quietLevel,
  removesWords,
  silencesNote,
} from '../../../shared/media/silences';
import {
  MIN_KEPT,
  SNAP_STEP,
  type Loudness,
  type TimedWord,
  type TimeRange,
  loudnessOf,
} from '../../../shared/text/words';

/** Levels a second, as LoudnessMeter makes them: one each SNAP_STEP. */
const RATE = 1 / SNAP_STEP;

/** A level from decibels. */
const level = (db: number) => 10 ** (db / 20);

/** A small, fixed wobble, so speech isn't one flat level. */
function wobble(seed: number) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647 - 0.5;
  };
}

/**
 * Loudness from stretches of `[seconds, kind]`: speech wobbles about
 * `loud` decibels, and a pause sits at `quiet`, each with a little noise.
 */
function loudnessOfParts(
  parts: readonly (readonly [number, 'speech' | 'pause'])[],
  { loud = -20, quiet = -60 }: { loud?: number; quiet?: number } = {},
): Loudness {
  const next = wobble(7);
  const levels: number[] = [];
  for (const [seconds, kind] of parts) {
    const count = Math.round(seconds * RATE);
    for (let index = 0; index < count; index++) {
      levels.push(
        kind === 'speech'
          ? level(loud + next() * 12)
          : level(quiet + next() * 4),
      );
    }
  }
  return { rate: RATE, levels: Float32Array.from(levels) };
}

const lengthOf = (loudness: Loudness) => loudness.levels.length / loudness.rate;

const close = (actual: number, expected: number, within = 0.011) =>
  assert.ok(
    Math.abs(actual - expected) <= within,
    `${actual} is not within ${within} of ${expected}`,
  );

/** A talk: speech, then pauses of 1, 0.3 and 2 seconds between it. */
const talkParts = [
  [2, 'speech'],
  [1, 'pause'],
  [1.5, 'speech'],
  [0.3, 'pause'],
  [1.5, 'speech'],
  [2, 'pause'],
  [1, 'speech'],
] as const;

describe('pause settings', () => {
  test('are kept within their ranges, and the pause left within the shortest', () => {
    assert.deepEqual(pauseSettings(0.5, 0.25), { shortest: 0.5, leave: 0.25 });
    assert.deepEqual(pauseSettings(0.01, 0), { shortest: 0.2, leave: 0 });
    assert.deepEqual(pauseSettings(99, 99), { shortest: 10, leave: 5 });
    assert.deepEqual(pauseSettings(0.4, 1), { shortest: 0.4, leave: 0.4 });
    assert.deepEqual(pauseSettings(Number.NaN, -1), {
      shortest: 0.2,
      leave: 0,
    });
  });
});

describe('weighing sound as it comes', () => {
  test('gives what loudnessOf gives for the samples at once, however they are split', () => {
    const next = wobble(3);
    const samples = Int16Array.from({ length: 8000 * 3 + 17 }, () =>
      Math.round(next() * 30000),
    );
    const meter = new LoudnessMeter(8000);
    for (let at = 0; at < samples.length; at += 777) {
      meter.push(samples.subarray(at, at + 777));
    }
    const streamed = meter.done();
    const held = loudnessOf(samples, 8000);
    assert.equal(streamed.rate, held.rate);
    assert.equal(streamed.levels.length, held.levels.length);
    for (let index = 0; index < held.levels.length; index++) {
      close(streamed.levels[index], held.levels[index], 1e-6);
    }
    close(meter.seconds, samples.length / 8000, 1e-9);
  });

  test('stops at the most it may weigh, and says it is full', () => {
    const meter = new LoudnessMeter(8000, 1);
    meter.push(new Int16Array(8000 * 3));
    assert.ok(meter.full);
    assert.equal(meter.done().levels.length, 200);
  });
});

describe('how quiet a pause is', () => {
  test('is found between the quiet and the loud parts of speech', () => {
    const quiet = quietLevel(loudnessOfParts(talkParts));
    assert.ok(quiet !== null);
    const db = decibels(quiet);
    assert.ok(db > -60 && db < -30, String(db));
  });

  test('follows speech recorded quietly', () => {
    const quiet = quietLevel(
      loudnessOfParts(talkParts, { loud: -50, quiet: -85 }),
    );
    assert.ok(quiet !== null);
    const db = decibels(quiet);
    assert.ok(db > -85 && db < -60, String(db));
  });

  test('is found above the hum of a noisy room', () => {
    const quiet = quietLevel(
      loudnessOfParts(talkParts, { loud: -14, quiet: -34 }),
    );
    assert.ok(quiet !== null);
    const db = decibels(quiet);
    assert.ok(db > -34 && db < -20, String(db));
  });

  test('is not found in music, nor in under half a second', () => {
    const music = loudnessOfParts([[30, 'speech']], { loud: -18 });
    assert.equal(quietLevel(music), null);
    const brief = loudnessOfParts([
      [0.2, 'speech'],
      [0.2, 'pause'],
    ]);
    assert.equal(quietLevel(brief), null);
    assert.equal(quietLevel({ rate: 0, levels: [] }), null);
  });
});

describe('finding pauses', () => {
  test('finds those at least the shortest long, where they are', () => {
    const loudness = loudnessOfParts(talkParts);
    const pauses = findPauses(loudness, 0.5, quietLevel(loudness)!);
    assert.equal(pauses.length, 2);
    close(pauses[0].start, 2);
    close(pauses[0].end, 3);
    close(pauses[1].start, 6.3);
    close(pauses[1].end, 8.3);
  });

  test('a short pause is found once the shortest is short enough', () => {
    const loudness = loudnessOfParts(talkParts);
    const pauses = findPauses(loudness, 0.25, quietLevel(loudness)!);
    assert.equal(pauses.length, 3);
  });

  test('a click inside a pause doesn’t end it, but a word does', () => {
    const levels = Float32Array.from({ length: RATE * 3 }, () => level(-60));
    // A click of 10 ms at 1 s, and a word of 100 ms at 2 s.
    levels.fill(level(-10), RATE, RATE + 2);
    levels.fill(level(-10), RATE * 2, RATE * 2 + RATE / 10);
    const pauses = findPauses({ rate: RATE, levels }, 0.5, level(-40));
    assert.equal(BLIP > 0.01, true);
    assert.deepEqual(
      pauses.map((pause) => [pause.start, pause.end]),
      [
        [0, 2],
        [2.1, 3],
      ],
    );
  });

  test('a level that isn’t a number counts as sound', () => {
    const levels = Float32Array.from({ length: RATE }, () => level(-60));
    levels.fill(Number.NaN, RATE / 2 - 10, RATE / 2 + 10);
    const pauses = findPauses({ rate: RATE, levels }, 0.4, level(-40));
    assert.equal(pauses.length, 2);
    close(pauses[0].end, 0.45, 1e-9);
  });
});

describe('shortening pauses', () => {
  test('leaves the pause asked for, half on each side', () => {
    const cuts = pauseCuts([{ start: 2, end: 3 }], 0.2, 10);
    assert.deepEqual(cuts, [{ start: 2.1, end: 2.9 }]);
    const none = pauseCuts([{ start: 2, end: 3 }], 0, 10);
    assert.deepEqual(none, [{ start: 2, end: 3 }]);
  });

  test('a pause at the start or end goes to the start or end', () => {
    const cuts = pauseCuts(
      [
        { start: 0, end: 1 },
        { start: 9, end: 10 },
      ],
      0.4,
      10,
    );
    assert.deepEqual(cuts, [
      { start: 0, end: 0.8 },
      { start: 9.2, end: 10 },
    ]);
  });

  test('a pause no longer than what is left isn’t cut, nor a silent file', () => {
    assert.deepEqual(pauseCuts([{ start: 2, end: 2.3 }], 0.3, 10), []);
    assert.deepEqual(pauseCuts([{ start: 0, end: 10 }], 0.3, 10), []);
  });

  test('each end moves to the quietest moment near it, inside its pause', () => {
    const levels = Float32Array.from({ length: RATE * 4 }, () => level(-50));
    // Quietest 30 ms after where the cut would start, and 20 ms before
    // where it would end.
    levels[Math.floor(2.13 * RATE)] = level(-80);
    levels[Math.floor(2.88 * RATE)] = level(-80);
    // Quieter still, but outside the pause.
    levels[Math.floor(1.98 * RATE)] = level(-90);
    const cuts = pauseCuts([{ start: 2, end: 3 }], 0.2, 4, {
      rate: RATE,
      levels,
    });
    assert.equal(cuts.length, 1);
    close(cuts[0].start, 2.1325, 0.003);
    close(cuts[0].end, 2.8825, 0.003);
  });
});

const word = (text: string, start: number, end: number): TimedWord => ({
  text,
  start,
  end,
});

describe('“um” and “uh”', () => {
  test('are found however they are written, in the languages known', () => {
    const words = [
      word('So,', 0, 0.3),
      word('Umm,', 0.4, 0.6),
      word('the', 0.7, 0.8),
      word('UH.', 0.9, 1),
      word('erm', 1.1, 1.2),
      word('umbrella', 1.3, 1.6),
    ];
    assert.deepEqual(fillerIndexes(words, 'en'), [1, 3, 4]);
    assert.deepEqual(fillerIndexes(words, 'en-GB'), [1, 3, 4]);
    // German "er" is "he", and a language whose sounds aren't known has
    // none.
    assert.deepEqual(fillerIndexes([word('er', 0, 1)], 'de'), []);
    assert.deepEqual(fillerIndexes([word('ähm', 0, 1)], 'de'), [0]);
    assert.deepEqual(fillerIndexes([word('euh', 0, 1)], 'fr'), [0]);
    assert.deepEqual(fillerIndexes(words, 'ja'), []);
  });

  test('Whisper is told it has heard them, so it doesn’t tidy them away', () => {
    assert.ok(fillerPrompt('en').includes('um'));
    assert.ok(fillerPrompt('en').includes('uh'));
    assert.deepEqual(fillerPrompt('xx'), []);
  });
});

const offer = (id: string, ready: boolean): EngineOffer => ({
  id,
  kind: id === 'macos' ? 'macos' : 'download',
  area: 'speech',
  name: id,
  ready,
  reason: null,
  download: null,
  onDisk: null,
});

describe('the engine that hears “um” and “uh”', () => {
  test('is never macOS’s, which leaves them out, and says so', () => {
    assert.equal(fillerEngine([offer('macos', true)]), null);
    assert.equal(
      fillerEngine([offer('macos', true), offer('whisper-small', false)]),
      null,
    );
    assert.match(FILLERS_NEED_WHISPER, /macOS’s speech engine leaves them out/);
    assert.match(FILLERS_NEED_WHISPER, /Settings › Engines/);
    assert.equal(fillerEngine([]), null);
  });

  test('is the Whisper that hears best of those ready', () => {
    const offers = [
      offer('macos', true),
      offer('whisper-base', true),
      offer('whisper-small', true),
      offer('whisper-large-v3-turbo', false),
    ];
    assert.equal(fillerEngine(offers)?.id, 'whisper-small');
    assert.equal(
      fillerEngine([...offers, offer('whisper-large-v3-turbo', true)])?.id,
      'whisper-large-v3-turbo',
    );
  });
});

/** Whether `ranges` are in order, apart, and within 0 and `length`. */
function inOrder(ranges: readonly TimeRange[], length: number) {
  let last = 0;
  for (const range of ranges) {
    assert.ok(range.start >= last, JSON.stringify(ranges));
    assert.ok(range.end > range.start);
    last = range.end;
  }
  assert.ok(last <= length);
}

describe('planning the cuts', () => {
  test('keeps the speech and shortens each long pause to what is left', () => {
    const loudness = loudnessOfParts(talkParts);
    const length = lengthOf(loudness);
    const plan = planSilences({ loudness, length, shortest: 0.5, leave: 0.2 });
    assert.equal(plan.noQuiet, false);
    assert.equal(plan.pauses.length, 2);
    assert.equal(plan.pausesCut, 2);
    inOrder(plan.kept, length);
    assert.equal(plan.kept.length, 3);
    // 0.8 s of the first pause and 1.8 s of the second go.
    close(plan.removed, 2.6, 0.06);
    // Every bit of speech is kept.
    for (const [from, to] of [
      [0, 2],
      [3, 4.5],
      [4.8, 6.3],
      [8.3, 9.3],
    ]) {
      assert.ok(
        plan.kept.some(
          (range) => range.start <= from + 1e-9 && range.end >= to - 1e-9,
        ),
        `${from}–${to} isn’t kept whole`,
      );
    }
  });

  test('cuts nothing in music, and says so', () => {
    const loudness = loudnessOfParts([[20, 'speech']], { loud: -16 });
    const plan = planSilences({
      loudness,
      length: 20,
      shortest: 0.5,
      leave: 0.2,
    });
    assert.equal(plan.noQuiet, true);
    assert.deepEqual(plan.kept, [{ start: 0, end: 20 }]);
    assert.equal(plan.removed, 0);
    assert.match(silencesNote(plan), /No pauses could be told/);
  });

  test('cuts an “um” with the pause after it, as cutting by words does', () => {
    const loudness = loudnessOfParts([
      [1, 'speech'],
      [0.3, 'pause'],
      [0.4, 'speech'],
      [0.3, 'pause'],
      [1, 'speech'],
    ]);
    const length = lengthOf(loudness);
    const words = [
      word('Well', 0, 1),
      word('um', 1.3, 1.7),
      word('then', 2, 3),
    ];
    const plan = planSilences({
      loudness,
      length,
      shortest: 0.5,
      leave: 0.2,
      words,
      language: 'en',
    });
    assert.deepEqual(plan.fillers, [1]);
    assert.equal(plan.pausesCut, 0);
    assert.equal(plan.kept.length, 2);
    // The "um" is gone, and "then" starts where it did.
    assert.ok(plan.kept[0].end <= 1.3 + 0.15 && plan.kept[0].end >= 1.25);
    assert.ok(plan.kept[1].start >= 1.95 && plan.kept[1].start <= 2.15);
    assert.match(silencesNote(plan), /^Cut 1 “um” and “uh”: /);
  });

  test('an “um” inside a long pause is one cut with it', () => {
    const loudness = loudnessOfParts([
      [1, 'speech'],
      [2, 'pause'],
      [1, 'speech'],
    ]);
    const words = [word('Right', 0, 1), word('uh', 1.9, 2), word('so', 3, 4)];
    const plan = planSilences({
      loudness,
      length: 4,
      shortest: 0.5,
      leave: 0.2,
      words,
      language: 'en',
    });
    assert.equal(plan.kept.length, 2);
    assert.match(silencesNote(plan), /^Cut 1 pause and 1 “um” and “uh”: /);
  });

  test('200 pauses make 200 cuts, kept apart and in order', () => {
    const parts: [number, 'speech' | 'pause'][] = [];
    for (let index = 0; index < 200; index++) {
      parts.push([1.2, 'speech'], [0.8, 'pause']);
    }
    parts.push([1, 'speech']);
    const loudness = loudnessOfParts(parts);
    const length = lengthOf(loudness);
    const plan = planSilences({ loudness, length, shortest: 0.5, leave: 0.2 });
    assert.equal(plan.pausesCut, 200);
    assert.equal(plan.kept.length, 201);
    inOrder(plan.kept, length);
    for (const range of plan.kept) {
      assert.ok(range.end - range.start >= MIN_KEPT);
    }
    close(plan.removed, 200 * 0.6, 0.5);
    assert.equal(plan.limited, false);
  });

  test('past the most cuts, the longest pauses are the ones cut', () => {
    const cuts = Array.from({ length: MAX_CUTS + 5 }, (_, index) => ({
      start: index * 10,
      end: index * 10 + (index % 7 === 0 ? 3 : 1),
    }));
    const kept = limitCuts(cuts, MAX_CUTS);
    assert.equal(kept.length, MAX_CUTS);
    inOrder(kept, Infinity);
    assert.ok(kept.some((cut) => cut.end - cut.start === 3));
    const short = cuts.filter((cut) => cut.end - cut.start === 1).length;
    assert.equal(
      kept.filter((cut) => cut.end - cut.start === 1).length,
      short - 5,
    );
  });

  test('a file left whole, or with nothing left, is kept as it is told', () => {
    assert.deepEqual(gapsOf([{ start: 0, end: 5 }], 5), []);
    assert.deepEqual(gapsOf([], 5), [{ start: 0, end: 5 }]);
    assert.deepEqual(
      gapsOf(
        [
          { start: 1, end: 2 },
          { start: 3, end: 4 },
        ],
        5,
      ),
      [
        { start: 0, end: 1 },
        { start: 2, end: 3 },
        { start: 4, end: 5 },
      ],
    );
  });
});

describe('what is said', () => {
  test('lengths, as a person reads them', () => {
    assert.equal(lengthWords(0), '0 s');
    assert.equal(lengthWords(42.4), '42 s');
    assert.equal(lengthWords(102), '1 min 42 s');
    assert.equal(lengthWords(120), '2 min');
    assert.equal(lengthWords(3720), '1 h 2 min');
    assert.equal(lengthWords(7200), '2 h');
    assert.equal(removesWords(102), 'Removes 1 min 42 s');
    assert.equal(removesWords(0.2), 'Removes nothing');
  });

  test('what was cut, and nothing at all where nothing was', () => {
    const loudness = loudnessOfParts(talkParts);
    const length = lengthOf(loudness);
    const plan = planSilences({ loudness, length, shortest: 0.5, leave: 0.2 });
    assert.equal(silencesNote(plan), 'Cut 2 pauses: 3 s in all.');
    const none = planSilences({ loudness, length, shortest: 5, leave: 0.2 });
    assert.match(silencesNote(none), /No pauses long enough/);
    assert.match(
      silencesNote({ ...plan, limited: true }),
      /Only the 2,000 longest pauses were cut\.$/,
    );
  });
});
