// SPDX-License-Identifier: GPL-3.0-or-later
// Words with times: tidying what an engine gave, the words file, the
// script check, reading Whisper's full JSON, the helper's lines with words,
// and the stretches to keep once words are deleted.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseHelperLine } from '../../../shared/helper/checks';
import { checkHelperRequest } from '../../../shared/helper/checks';
import {
  MIN_KEPT,
  SNAP_AFTER,
  SNAP_BEFORE,
  type TimedWord,
  keptRanges,
  loudnessOf,
  quietestNear,
  readWordTimes,
  shiftWords,
  spaced,
  tidyWords,
  wordTimesJson,
  wordsFileFor,
  wordsText,
  wrongScript,
} from '../../../shared/text/words';
import {
  WHISPER_ALIGNMENT,
  readWhisperWords,
  whisperArgs,
} from '../../../shared/whisper';

const word = (text: string, start: number, end: number): TimedWord => ({
  text,
  start,
  end,
});

/** Five words, each half a second with a quarter-second pause after. */
const five = [
  word('one', 0.5, 1),
  word('two', 1.25, 1.75),
  word('three', 2, 2.5),
  word('four', 2.75, 3.25),
  word('five', 3.5, 4),
];

const near = (actual: number, expected: number, room = 1e-9) =>
  assert.ok(
    Math.abs(actual - expected) <= room,
    `${actual} is not ${expected}`,
  );

const sameRanges = (
  actual: { start: number; end: number }[],
  expected: [number, number][],
) => {
  assert.equal(actual.length, expected.length, JSON.stringify(actual));
  actual.forEach((range, index) => {
    near(range.start, expected[index][0]);
    near(range.end, expected[index][1]);
  });
};

describe('tidying the words an engine gave', () => {
  test('punctuation heard alone joins the word before it', () => {
    assert.deepEqual(
      tidyWords([
        word(',', 0, 0.1),
        word(' Hello', 0, 0.4),
        word(',', 0.4, 0.45),
        word(' there', 0.5, 0.9),
        word('.', 0.9, 1),
      ]),
      [word('Hello,', 0, 0.45), word('there.', 0.5, 1)],
    );
  });

  test('times never go back, and what isn’t a word is passed over', () => {
    assert.deepEqual(
      tidyWords([
        word('a', 1, 2),
        word('b', 0.5, 0.4),
        { text: 'c', start: -1, end: 2 },
        { text: 'd', start: Number.NaN, end: 2 },
        { text: 7, start: 0, end: 1 },
        null,
        'e',
        word('   ', 3, 4),
        word('f\u0000\ng', 3, 4),
      ]),
      [word('a', 1, 2), word('b', 1, 1), word('f g', 3, 4)],
    );
  });

  test('moved to where a piece of a longer recording starts', () => {
    assert.deepEqual(shiftWords([word('a', 0.5, 1)], 60), [
      word('a', 60.5, 61),
    ]);
  });
});

describe('languages written without spaces', () => {
  test('are joined without them', () => {
    assert.equal(spaced('en-GB'), true);
    assert.equal(spaced('ja'), false);
    assert.equal(spaced('zh-Hant-TW'), false);
    assert.equal(spaced('th'), false);
    const words = [word('今日', 0, 0.4), word('は', 0.4, 0.5)];
    assert.equal(wordsText(words, 'ja'), '今日は');
    assert.equal(wordsText(five.slice(0, 2), 'en'), 'one two');
  });

  test('each of their words can be cut on its own', () => {
    const words = [
      word('今日', 0, 0.4),
      word('は', 0.4, 0.5),
      word('晴れ', 0.5, 0.9),
    ];
    sameRanges(keptRanges(words, [1], 1), [
      [0, 0.4],
      [0.5, 1],
    ]);
  });
});

describe('the script words are written in', () => {
  test('Hindi in the letters of Urdu is told apart', () => {
    assert.equal(wrongScript('hi', [word('नमस्ते', 0, 1)]), false);
    assert.equal(wrongScript('hi-IN', [word('آپ کیسے ہیں', 0, 1)]), true);
    assert.equal(wrongScript('ur', [word('آپ کیسے ہیں', 0, 1)]), false);
  });

  test('languages in Latin letters, and too few letters, aren’t checked', () => {
    assert.equal(wrongScript('en', [word('привет', 0, 1)]), false);
    assert.equal(wrongScript('hi', [word('OK', 0, 1)]), false);
    assert.equal(wrongScript('hi', [word('123', 0, 1)]), false);
  });

  test('Japanese may mix its scripts, and a few Latin letters', () => {
    assert.equal(
      wrongScript('ja', [word('今日はいい天気', 0, 1), word('OK', 1, 2)]),
      false,
    );
  });
});

describe('the words file', () => {
  test('is named after its transcript', () => {
    assert.equal(
      wordsFileFor('Meeting 2026-12-09 at 10.15.32.txt'),
      'Meeting 2026-12-09 at 10.15.32.words.json',
    );
    assert.equal(wordsFileFor('Talk 2.txt'), 'Talk 2.words.json');
    assert.equal(wordsFileFor('notes'), 'notes.words.json');
  });

  test('is read back as it was written, to the millisecond', () => {
    const text = wordTimesJson({
      words: [word('Hello,', 0.12345, 0.5), word('there.', 0.6, 1.0004)],
      language: 'en-GB',
      engine: 'macos',
    });
    assert.deepEqual(readWordTimes(text), {
      words: [word('Hello,', 0.123, 0.5), word('there.', 0.6, 1)],
      language: 'en-GB',
      engine: 'macos',
    });
  });

  test('anything else is refused', () => {
    assert.equal(readWordTimes('{ not json'), null);
    assert.equal(readWordTimes('[]'), null);
    assert.equal(
      readWordTimes('{"v":2,"words":[],"language":"en","engine":"macos"}'),
      null,
    );
    assert.equal(
      readWordTimes('{"v":1,"words":[],"language":"../x","engine":"macos"}'),
      null,
    );
    assert.deepEqual(
      readWordTimes(
        '{"v":1,"words":[{"text":"a","start":1,"end":2},{"text":"b"}],"language":"en","engine":"macos"}',
      )?.words,
      [word('a', 1, 2)],
    );
  });
});

describe('Whisper’s words', () => {
  test('it is asked to line words up, and for the full JSON', () => {
    const base = {
      model: '/m/ggml-base.bin',
      audio: '/run/sound.wav',
      language: 'en',
      out: '/run/heard',
    };
    const plain = whisperArgs(base);
    assert.ok(plain.includes('--output-json'));
    assert.ok(!plain.includes('--output-json-full'));
    assert.ok(!plain.includes('--dtw'));
    const words = whisperArgs({ ...base, words: 'base' });
    assert.equal(words[words.indexOf('--dtw') + 1], 'base');
    assert.ok(words.includes('--no-flash-attn'));
    assert.ok(words.includes('--output-json-full'));
    assert.ok(!words.includes('--output-json'));
    assert.deepEqual(words.slice(-2), ['--file', '/run/sound.wav']);
    // A model with no preset still gives its own times.
    const own = whisperArgs({ ...base, words: '' });
    assert.ok(!own.includes('--dtw'));
    assert.ok(own.includes('--output-json-full'));
    assert.equal(WHISPER_ALIGNMENT['whisper-base'], 'base');
    assert.equal(WHISPER_ALIGNMENT['whisper-large-v3-turbo'], 'large.v3.turbo');
  });

  /** A full JSON file as `whisper-cli` writes it, read as single bytes. */
  const file = (tokens: unknown[], from = 0, language = 'en') =>
    Buffer.from(
      JSON.stringify({
        result: { language },
        transcription: [{ offsets: { from, to: 5000 }, text: '', tokens }],
      }),
    ).toString('latin1');
  const token = (text: string, dtw: number) => ({ text, t_dtw: dtw });

  test('pieces become words, each starting where the one before ended', () => {
    const read = readWhisperWords(
      file(
        [
          token('[_BEG_]', -1),
          token(' Hello', 50),
          token(',', 52),
          token(' every', 80),
          token('one', 95),
          token('.', 96),
          token('[_TT_250]', -1),
        ],
        200,
      ),
      'en',
    );
    assert.deepEqual(read, {
      language: 'en',
      words: [word('Hello,', 0.2, 0.52), word('everyone.', 0.52, 0.96)],
    });
  });

  test('a letter split over two pieces is joined before it is read', () => {
    // "नमस्ते", its bytes cut in the middle of a letter.
    const bytes = Buffer.from(' नमस्ते');
    const first = bytes.subarray(0, 5).toString('latin1');
    const rest = bytes.subarray(5).toString('latin1');
    const json = JSON.stringify({
      result: { language: 'hi' },
      transcription: [
        {
          offsets: { from: 0, to: 1000 },
          tokens: [
            { text: '@@1', t_dtw: 30 },
            { text: '@@2', t_dtw: 60 },
          ],
        },
      ],
    });
    const read = readWhisperWords(
      Buffer.from(json)
        .toString('latin1')
        .replace('@@1', first)
        .replace('@@2', rest),
      'hi',
    );
    assert.deepEqual(read?.words, [word('नमस्ते', 0, 0.6)]);
  });

  test('without alignment, each piece’s own times', () => {
    const read = readWhisperWords(
      file([
        { text: ' Hi', offsets: { from: 100, to: 400 }, t_dtw: -1 },
        { text: ' you', offsets: { from: 500, to: 800 } },
      ]),
      'en',
    );
    assert.deepEqual(read?.words, [
      word('Hi', 0.1, 0.4),
      word('you', 0.5, 0.8),
    ]);
  });

  test('in a language without spaces, each piece is a word', () => {
    const read = readWhisperWords(
      file(
        [
          token('今日', 40),
          token('は', 50),
          token('晴れ', 90),
          token('。', 91),
        ],
        0,
        'ja',
      ),
      'auto',
    );
    assert.deepEqual(read?.words, [
      word('今日', 0, 0.4),
      word('は', 0.4, 0.5),
      word('晴れ。', 0.5, 0.91),
    ]);
  });

  test('what isn’t such a file is refused, and bad pieces passed over', () => {
    assert.equal(readWhisperWords('{ not json', 'en'), null);
    assert.equal(readWhisperWords('{"transcription":{}}', 'en'), null);
    assert.deepEqual(
      readWhisperWords(
        file([null, 'x', { text: 5 }, { text: ' a' }, token(' b', 20)]),
        'en',
      )?.words,
      [word('b', 0, 0.2)],
    );
  });
});

describe('the helper’s words', () => {
  const request = { audio: '/a/sound.wav', language: 'en' };

  test('are asked for only as a yes or no', () => {
    assert.deepEqual(
      checkHelperRequest('transcribe', { ...request, words: true }),
      { ...request, words: true },
    );
    assert.deepEqual(
      checkHelperRequest('transcribe', { ...request, words: false }),
      request,
    );
    assert.equal(
      checkHelperRequest('transcribe', { ...request, words: 'yes' }),
      null,
    );
  });

  const line = (words: unknown) =>
    JSON.stringify({ type: 'segment', start: 0, end: 1, text: 'Hi.', words });

  test('come with each line where they were asked for', () => {
    assert.deepEqual(
      parseHelperLine(
        'transcribe',
        { ...request, words: true },
        line([{ text: 'Hi.', start: 0.1, end: 0.6 }]),
      ),
      {
        type: 'segment',
        start: 0,
        end: 1,
        text: 'Hi.',
        words: [{ text: 'Hi.', start: 0.1, end: 0.6 }],
      },
    );
  });

  test('are left out where they weren’t', () => {
    assert.deepEqual(
      parseHelperLine(
        'transcribe',
        request,
        line([{ text: 'Hi.', start: 0.1, end: 0.6 }]),
      ),
      { type: 'segment', start: 0, end: 1, text: 'Hi.' },
    );
  });

  test('a line with a word that isn’t one is refused', () => {
    const asked = { ...request, words: true };
    for (const words of [
      'Hi',
      [{ text: 'Hi.', start: 0.6, end: 0.1 }],
      [{ text: 'Hi.', start: -1, end: 0.1 }],
      [{ text: 'x'.repeat(201), start: 0, end: 0.1 }],
      [null],
    ]) {
      assert.equal(parseHelperLine('transcribe', asked, line(words)), null);
    }
  });
});

describe('the stretches kept once words are deleted', () => {
  test('deleting nothing keeps it all; deleting everything keeps nothing', () => {
    sameRanges(keptRanges(five, [], 5), [[0, 5]]);
    assert.deepEqual(keptRanges(five, [0, 1, 2, 3, 4], 5), []);
    assert.deepEqual(keptRanges([], [], 0), []);
  });

  test('a word and the pause after it go; the pause before stays', () => {
    sameRanges(keptRanges(five, [2], 5), [
      [0, 2],
      [2.75, 5],
    ]);
  });

  test('a pause between two kept words is never cut', () => {
    const kept = keptRanges(five, [0, 4], 5);
    sameRanges(kept, [[1.25, 3.5]]);
  });

  test('deleted at the start or end, cut from the very start or to the very end', () => {
    sameRanges(keptRanges(five, [0], 5), [[1.25, 5]]);
    sameRanges(keptRanges(five, [4], 5), [[0, 3.5]]);
  });

  test('runs that touch, or leave a sliver between them, are one cut', () => {
    sameRanges(keptRanges(five, [1, 2], 5), [
      [0, 1.25],
      [2.75, 5],
    ]);
    // A kept word so short it is only a click goes with its neighbours.
    const short = [
      word('a', 0, 0.5),
      word('b', 1, 1.5),
      word('c', 2, 2.01),
      word('d', 2.01, 2.5),
      word('e', 3, 3.5),
    ];
    sameRanges(keptRanges(short, [1, 3], 4), [
      [0, 1],
      [3, 4],
    ]);
  });

  test('words whose times overlap, or come out of order, are cut as heard', () => {
    const overlapping = [word('a', 0, 1.2), word('b', 1, 2), word('c', 1.9, 3)];
    sameRanges(keptRanges(overlapping, [1], 3), [
      [0, 1],
      [1.9, 3],
    ]);
    const shuffled = [five[3], five[0], five[4], five[1], five[2]];
    // "four" (index 0 here) deleted.
    sameRanges(keptRanges(shuffled, [0], 5), [
      [0, 2.75],
      [3.5, 5],
    ]);
  });

  test('indexes that aren’t words are passed over', () => {
    sameRanges(keptRanges(five, [-1, 9, 1.5, Number.NaN], 5), [[0, 5]]);
  });

  test('with no length known, the last word’s end is the end', () => {
    sameRanges(keptRanges(five, [4], Number.NaN), [[0, 3.5]]);
  });
});

describe('moving a cut to the quietest moment near it', () => {
  /** Loud everywhere but `quiet`, in 5 ms steps. */
  const sound = (seconds: number, quiet: [number, number][]) => {
    const rate = 200;
    const levels = new Float32Array(seconds * rate).fill(0.8);
    for (const [from, to] of quiet) {
      for (let index = Math.round(from * rate); index < to * rate; index++) {
        levels[index] = 0.01;
      }
    }
    return { rate, levels };
  };

  test('a cut lands in the silence within its window', () => {
    const loudness = sound(5, [[2.1, 2.12]]);
    near(quietestNear(2, loudness, 1.95, 2.15), 2.1025);
    // None quieter than the rest in reach: the nearest of the loudest.
    near(quietestNear(4.001, sound(5, []), 3.95, 4.15), 4.0025);
  });

  test('beyond what is known, the engine’s time stays', () => {
    assert.equal(quietestNear(9, sound(1, []), 8.95, 9.15), 9);
    assert.equal(quietestNear(1, { rate: 0, levels: [] }, 0.9, 1.1), 1);
  });

  test('a cut moves no further than its window', () => {
    // The silence lies just outside the window on both sides.
    const loudness = sound(5, [
      [2 - SNAP_BEFORE - 0.03, 2 - SNAP_BEFORE - 0.01],
      [2 + SNAP_AFTER + 0.01, 2 + SNAP_AFTER + 0.03],
    ]);
    const kept = keptRanges(five, [2], 5, loudness);
    assert.equal(kept.length, 2);
    assert.ok(kept[0].end >= 2 - SNAP_BEFORE - 1e-9);
    assert.ok(kept[0].end <= 2 + SNAP_AFTER + 1e-9);
  });

  test('both ends of a cut move into the pauses that engines start words before', () => {
    // Engines start words early: the real pauses are a little later.
    const loudness = sound(5, [
      [2.05, 2.07],
      [2.85, 2.87],
    ]);
    const [before, after] = keptRanges(five, [2], 5, loudness);
    near(before.end, 2.0525);
    near(after.start, 2.8525);
  });

  test('a short word deleted is never left in by its cuts crossing', () => {
    const words = [word('a', 0, 1), word('b', 1, 1.04), word('c', 1.04, 2)];
    // The quietest moments lie the wrong way round.
    const loudness = sound(3, [
      [1.1, 1.12],
      [0.96, 0.98],
    ]);
    const kept = keptRanges(words, [1], 3, loudness);
    assert.equal(kept.length, 2);
    assert.ok(kept[1].start - kept[0].end >= 0);
    assert.ok(kept[0].end <= 1.04 && kept[1].start >= kept[0].end);
  });

  test('a word an engine starts late, after a pause, keeps its first sounds', () => {
    // "Thank" sounds from 2.9, and is said to start at 3; a quieter moment
    // inside it, at 3.1, must not draw the cut into the word.
    const words = [
      word('terrible', 1, 2),
      word('week', 2, 3),
      word('Thank', 3, 4),
    ];
    const levels = sound(5, [[2.5, 2.9]]);
    levels.levels[Math.round(3.1 * levels.rate)] = 0;
    const [, after] = keptRanges(words, [1], 5, levels);
    assert.ok(after.start >= 2.5 && after.start <= 2.9, String(after.start));
    near(after.start, 2.88);
  });

  test('a pause before the word cut is not taken for the one after it', () => {
    // "well [pause] a thank": only the short "a" is cut, so the pause before
    // it is no place to start from again.
    const words = [
      word('well', 0, 1),
      word('a', 1.5, 1.6),
      word('thank', 1.6, 3),
    ];
    const kept = keptRanges(words, [1], 3, sound(3, [[1, 1.5]]));
    assert.ok(kept[1].start >= 1.55, String(kept[1].start));
  });

  test('loudness is weighed in 5 ms steps', () => {
    const rate = 16_000;
    const samples = new Int16Array(rate / 10).fill(16_384);
    samples.fill(0, 800, 880);
    const loudness = loudnessOf(samples, rate);
    assert.equal(loudness.rate, 200);
    assert.equal(loudness.levels.length, 20);
    near(loudness.levels[0], 0.5, 1e-6);
    assert.equal(loudness.levels[10], 0);
    assert.ok(MIN_KEPT > 0);
  });
});

describe('a sound the engine passed over, before a cut', () => {
  // "one", a pause, an "um" it didn't name, a pause, "two", "three".
  const words = [word('one', 0, 0.5), word('two', 2, 2.5), word('three', 3, 4)];
  const rate = 200;
  const levelsWith = (...loud: [number, number][]) => ({
    rate,
    levels: Float32Array.from({ length: 4 * rate }, (_, index) =>
      loud.some(([from, to]) => index / rate >= from && index / rate < to)
        ? 0.2
        : 0.001,
    ),
  });
  const said: [number, number][] = [
    [0, 0.5],
    [2, 2.5],
    [3, 4],
  ];

  test('goes with the words deleted after it', () => {
    const [kept] = keptRanges(words, [1], 4, levelsWith(...said, [1, 1.4]));
    assert.ok(kept.end > 0.5 && kept.end <= 1, String(kept.end));
  });

  test('stays where the word after it is kept', () => {
    const kept = keptRanges(words, [2], 4, levelsWith(...said, [1, 1.4]));
    assert.equal(kept.length, 1);
    assert.ok(kept[0].end >= 2.5, String(kept[0].end));
  });

  test('is nothing where the pause is quiet, or too short to be one', () => {
    for (const click of [[], [[1, 1.02]]] as [number, number][][]) {
      const [kept] = keptRanges(words, [1], 4, levelsWith(...said, ...click));
      assert.ok(kept.end >= 1.9, String(kept.end));
    }
  });

  test('isn’t guessed at where nothing parts it from the word before', () => {
    const [kept] = keptRanges(words, [1], 4, levelsWith([0, 4]));
    assert.ok(kept.end >= 1.9, String(kept.end));
  });
});
