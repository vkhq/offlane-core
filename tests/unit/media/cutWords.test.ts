// SPDX-License-Identifier: GPL-3.0-or-later
// What Cut by Words' page hands its tool: the plan written and checked as
// untrusted, the words' print, each cut moved to the quiet, and the
// subtitles of what is kept, timed to the cut file, after many cuts.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  cutCues,
  cutPlanJson,
  MAX_SPANS,
  movedWords,
  NOTHING_KEPT,
  NOTHING_STRUCK,
  PLAN_UNREADABLE,
  readCutPlan,
  snapSpans,
  spansByWords,
  subtitlesFile,
  TOO_MANY_CUTS,
  wordsPrint,
} from '../../../shared/media/cutWords';
import {
  fixWord,
  noEdits,
  spansToKeep,
  strikeWords,
} from '../../../shared/media/wordEdits';
import {
  type Loudness,
  SNAP_STEP,
  type TimedWord,
  type TimeRange,
  type WordTimes,
} from '../../../shared/text/words';

const times = (words: TimedWord[]): WordTimes => ({
  words,
  language: 'en',
  engine: 'whisper-base',
});

/** `count` words, each 0.4 s long with 0.1 s between. */
const many = (count: number): TimedWord[] =>
  Array.from({ length: count }, (_, index) => ({
    text: `w${index}`,
    start: index * 0.5,
    end: index * 0.5 + 0.4,
  }));

const plan = (value: unknown) => JSON.stringify(value);

describe('the plan the page sends', () => {
  test('is read back as it was written', () => {
    const words = many(10);
    let edits = strikeWords(noEdits(), 10, 3, 4);
    edits = fixWord(edits, words, 7, 'seven');
    const spans = spansToKeep(words, edits, 5);
    const print = wordsPrint(times(words));
    const read = readCutPlan(
      cutPlanJson({ spans, fixes: edits.fixes, print }),
      5,
    );
    assert.ok('plan' in read);
    assert.deepEqual(read.plan.spans, spans);
    assert.deepEqual([...read.plan.fixes], [[7, 'seven']]);
    assert.equal(read.plan.print, print);
  });

  test('anything that isn’t a plan is refused, in words', () => {
    const print = '0123abcd';
    for (const text of [
      'nope',
      'null',
      '[]',
      plan({ v: 2, spans: [[0, 1]], fixes: [], print }),
      plan({ v: 1, spans: [[0, 1]], fixes: [], print: 'XYZ' }),
      plan({ v: 1, spans: [[0, 1]], fixes: {}, print }),
      plan({ v: 1, spans: [[1, 0]], fixes: [], print }),
      plan({ v: 1, spans: [[-1, 1]], fixes: [], print }),
      plan({ v: 1, spans: [[0, 'x']], fixes: [], print }),
      plan({ v: 1, spans: [[0, 1, 2]], fixes: [], print }),
      // Out of order, or overlapping.
      plan({
        v: 1,
        spans: [
          [3, 4],
          [1, 2],
        ],
        fixes: [],
        print,
      }),
      plan({
        v: 1,
        spans: [
          [0, 2],
          [1, 3],
        ],
        fixes: [],
        print,
      }),
      // Past the end of the file.
      plan({ v: 1, spans: [[20, 30]], fixes: [], print }),
      // Words put right by a place no transcript has, or as nothing.
      plan({ v: 1, spans: [[0, 1]], fixes: [[-1, 'x']], print }),
      plan({ v: 1, spans: [[0, 1]], fixes: [[1.5, 'x']], print }),
      plan({ v: 1, spans: [[0, 1]], fixes: [[1, '...']], print }),
      plan({ v: 1, spans: [[0, 1]], fixes: [[1, 'a\u0007b']], print }),
      plan({ v: 1, spans: [[0, 1]], fixes: [[1, 'a\u2028b']], print }),
      plan({ v: 1, spans: [[0, 1]], fixes: [[1, 'a'.repeat(201)]], print }),
      plan({
        v: 1,
        spans: [[0, 1]],
        fixes: [
          [1, 'a'],
          [1, 'b'],
        ],
        print,
      }),
    ]) {
      assert.deepEqual(
        readCutPlan(text, 10),
        { problem: PLAN_UNREADABLE },
        text,
      );
    }
  });

  test('keeping everything, nothing, or too much to cut is said plainly', () => {
    const print = '0123abcd';
    assert.deepEqual(
      readCutPlan(plan({ v: 1, spans: [[0, 10]], fixes: [], print }), 10),
      { problem: NOTHING_STRUCK },
    );
    assert.deepEqual(
      readCutPlan(plan({ v: 1, spans: [], fixes: [], print }), 10),
      { problem: NOTHING_KEPT },
    );
    // A sliver too short to hear is no more than nothing.
    assert.deepEqual(
      readCutPlan(plan({ v: 1, spans: [[1, 1.001]], fixes: [], print }), 10),
      { problem: NOTHING_KEPT },
    );
    const spans = Array.from({ length: MAX_SPANS + 1 }, (_, index) => [
      index,
      index + 0.5,
    ]);
    assert.deepEqual(
      readCutPlan(plan({ v: 1, spans, fixes: [], print }), 10_000),
      { problem: TOO_MANY_CUTS },
    );
  });

  test('a stretch ending a little past the file ends with it', () => {
    const read = readCutPlan(
      plan({
        v: 1,
        spans: [
          [0, 2],
          [3, 10.3],
        ],
        fixes: [],
        print: '0123abcd',
      }),
      10,
    );
    assert.ok('plan' in read);
    assert.deepEqual(read.plan.spans.at(-1), { start: 3, end: 10 });
  });
});

describe('the words’ print', () => {
  test('is the same for the same words, and not for others', () => {
    const words = many(50);
    const print = wordsPrint(times(words));
    assert.match(print, /^[0-9a-f]{8}$/);
    assert.equal(wordsPrint(times(many(50))), print);
    const moved = many(50);
    moved[20] = { ...moved[20], start: moved[20].start + 0.01 };
    assert.notEqual(wordsPrint(times(moved)), print);
    const renamed = many(50);
    renamed[3] = { ...renamed[3], text: 'other' };
    assert.notEqual(wordsPrint(times(renamed)), print);
    assert.notEqual(wordsPrint({ ...times(words), language: 'de' }), print);
    assert.notEqual(wordsPrint(times(many(49))), print);
  });
});

describe('each cut moved to the quiet', () => {
  /** Loud, but quiet from `from` to `to` seconds, `length` long. */
  function quietAt(length: number, from: number, to: number): Loudness {
    const rate = 1 / SNAP_STEP;
    const levels = new Float32Array(Math.round(length * rate));
    for (let index = 0; index < levels.length; index++) {
      const at = index / rate;
      levels[index] = at >= from && at < to ? 0.001 : 0.3;
    }
    return { rate, levels };
  }

  test('moves within its window, toward where the word is heard', () => {
    // A cut from 2 to 3: quiet just after 2, and just after 3.
    const loudness = quietAt(6, 2.1, 2.12);
    const snapped = snapSpans(
      [
        { start: 0, end: 2 },
        { start: 3, end: 6 },
      ],
      loudness,
      6,
    );
    assert.ok(Math.abs(snapped[0].end - 2.11) < 0.01, String(snapped[0].end));
    // The very start and end of the file never move.
    assert.equal(snapped[0].start, 0);
    assert.equal(snapped.at(-1)!.end, 6);
  });

  test('never moves past the next stretch, nor leaves a sliver', () => {
    const loudness = quietAt(6, 0, 6);
    const snapped = snapSpans(
      [
        { start: 0, end: 2 },
        { start: 2.05, end: 6 },
      ],
      loudness,
      6,
    );
    for (let index = 1; index < snapped.length; index++) {
      assert.ok(snapped[index].start >= snapped[index - 1].end);
    }
    for (const span of snapped) assert.ok(span.end - span.start >= 0.02);
  });
});

describe('the subtitles of what is kept', () => {
  test('words cut go, and the rest are timed to the cut file', () => {
    const words = many(6);
    const kept = [
      { start: 0, end: 1 },
      { start: 2, end: 3 },
    ];
    const moved = movedWords(words, new Map([[4, 'four']]), kept);
    assert.deepEqual(
      moved.map((word) => word.text),
      ['w0', 'w1', 'four', 'w5'],
    );
    assert.deepEqual(
      moved.map((word) => [word.start, word.end]),
      [
        [0, 0.4],
        [0.5, 0.9],
        [1, 1.4],
        [1.5, 1.9],
      ],
    );
  });

  test('after 50 cuts, each line is where its words are in the cut file', () => {
    const words = many(400);
    let edits = noEdits();
    for (let index = 0; index < 50; index++) {
      edits = strikeWords(edits, words.length, index * 8 + 3, index * 8 + 4);
    }
    const kept = spansToKeep(words, edits, 200);
    assert.equal(kept.length, 51);
    const length = kept.reduce((sum, span) => sum + span.end - span.start, 0);
    const cues = cutCues(words, edits.fixes, kept);
    const text = cues.flatMap((cue) => cue.lines).join(' ');
    assert.ok(!/\bw3\b|\bw4\b|\bw11\b|\bw12\b/.test(text), text);
    assert.ok(text.includes('w5') && text.includes('w399'));
    // In order, apart, and within the cut file.
    for (let index = 0; index < cues.length; index++) {
      assert.ok(cues[index].end >= cues[index].start);
      if (index > 0) assert.ok(cues[index].start >= cues[index - 1].end);
    }
    assert.ok(cues.at(-1)!.end <= length + 1);
    // The last word ends where the cut file ends.
    const moved = movedWords(words, edits.fixes, kept);
    assert.ok(Math.abs(moved.at(-1)!.end - (length - 0.1)) < 1e-6);
  });

  test('are written as SRT or VTT, or not at all', () => {
    const cues = cutCues(many(3), new Map(), [{ start: 0, end: 2 }]);
    assert.match(subtitlesFile(cues, 'SRT')!.text, /^1\n00:00:00,000 --> /);
    assert.equal(subtitlesFile(cues, 'SRT')!.ext, 'srt');
    assert.match(subtitlesFile(cues, 'VTT')!.text, /^WEBVTT\n/);
    assert.equal(subtitlesFile(cues, 'None'), null);
  });
});

describe('cuts placed by the words and the sound together', () => {
  const times: WordTimes = {
    words: [
      { text: 'One', start: 0.1, end: 1 },
      { text: 'two', start: 1, end: 2 },
      { text: 'three', start: 2.1, end: 3 },
    ],
    language: 'en',
    engine: 'macos',
  };
  // "three" sounds from 2, after a pause, though it is said to start at 2.1.
  const rate = 200;
  const levels = new Float32Array(3 * rate).fill(0.8);
  levels.fill(0, Math.round(1.6 * rate), 2 * rate);
  const loudness = { rate, levels };
  const planned = (spans: TimeRange[], print = wordsPrint(times)) => ({
    spans,
    fixes: new Map<number, string>(),
    print,
  });
  const spans = [
    { start: 0, end: 1 },
    { start: 2.1, end: 3 },
  ];

  test('a word the engine started late is whole', () => {
    const kept = spansByWords(planned(spans), times, loudness, 3);
    assert.ok(kept && kept[1].start < 2 && kept[1].start > 1.9, String(kept));
  });

  test('other words, or a plan of more than whole words, are left to the plan', () => {
    assert.equal(
      spansByWords(planned(spans, '00000000'), times, loudness, 3),
      null,
    );
    const odd = [
      { start: 0, end: 0.8 },
      { start: 2.1, end: 3 },
    ];
    assert.equal(spansByWords(planned(odd), times, loudness, 3), null);
  });
});
