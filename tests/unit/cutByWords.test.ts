// SPDX-License-Identifier: GPL-3.0-or-later
// Cut by Words, run through the queue with FFmpeg where it is here: a
// video cut to the stretches its page kept, picture and sound alike, with
// subtitles timed to the cut file and the words put right; a sound file
// kept in its format; the original never changed; and a plan that can't
// be read, a file with no sound, or words no longer at hand each said
// plainly.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

import type { ResolvedFfmpeg } from '../../src/engine/binaries';
import { FileWords, setFileWords } from '../../src/media/fileWords';
import { workFolderPrefix } from '../../src/tools/output';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import { exposureOf } from '../../shared/core/exposure';
import {
  cutPlanJson,
  NOTHING_STRUCK,
  PLAN_UNREADABLE,
  wordsPrint,
} from '../../shared/media/cutWords';
import {
  fixWord,
  noEdits,
  spansToKeep,
  strikeWords,
  type WordEdits,
} from '../../shared/media/wordEdits';
import { recipeUses } from '../../shared/recipes/tools';
import type { TimedWord, WordTimes } from '../../shared/text/words';
import type { ToolJob } from '../../shared/tools';
import handler, {
  NO_SOUND,
  NO_WORDS,
  WORDS_CHANGED,
} from '../../tools/video/cut-by-words/handler';
import launch from '../../tools/video/cut-by-words/launch';
import { ffmpeg, ffprobe, noFfmpeg } from '../fixtures/media';
import { freshDir } from '../fixtures/texts';

/** A tone for each word, a second each with quiet between: `count` words
 *  over `count` seconds, as a WAV or a video with that sound. */
function made(count: number, kind: 'video' | 'wav' | 'silent'): string {
  const loud = Array.from(
    { length: count },
    (_, index) => `between(t,${index + 0.1},${index + 0.7})`,
  ).join('+');
  const out = path.join(
    freshDir('cut-by-words'),
    kind === 'wav' ? 'talk.wav' : 'talk.mp4',
  );
  const sound = `sine=frequency=440:sample_rate=48000:duration=${count},volume='if(${loud},0.5,0)':eval=frame`;
  const result = spawnSync(ffmpeg!, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...(kind === 'wav'
      ? []
      : [
          '-f',
          'lavfi',
          '-i',
          `testsrc=duration=${count}:size=160x120:rate=25`,
        ]),
    ...(kind === 'silent' ? [] : ['-f', 'lavfi', '-i', sound]),
    ...(kind === 'wav'
      ? ['-c:a', 'pcm_s16le']
      : kind === 'silent'
        ? ['-c:v', 'mpeg4', '-q:v', '5']
        : ['-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-b:a', '96k']),
    ...(kind === 'silent' ? [] : ['-shortest']),
    out,
  ]);
  assert.equal(result.status, 0, String(result.stderr));
  return out;
}

/** The words of a file made by `made`: one to each tone. */
const wordsFor = (count: number): WordTimes => ({
  words: Array.from(
    { length: count },
    (_, index): TimedWord => ({
      text: `word${index}`,
      start: index + 0.1,
      end: index + 0.7,
    }),
  ),
  language: 'en',
  engine: 'whisper-base',
});

/** The length of each stream of `file`, by kind. */
function streamSeconds(file: string): Record<string, number> {
  const result = spawnSync(
    ffprobe!,
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,duration',
      '-of',
      'json',
      file,
    ],
    { encoding: 'utf8' },
  );
  const { streams } = JSON.parse(result.stdout) as {
    streams: { codec_type: string; duration: string }[];
  };
  return Object.fromEntries(
    streams.map((stream) => [stream.codec_type, Number(stream.duration)]),
  );
}

/** The core's words, which the page heard as `times` for `file`. */
async function heard(file: string, times: WordTimes | null): Promise<void> {
  const words = new FileWords({
    libraryFolder: () => null,
    ffmpeg: () => ffmpeg,
    engines: {
      offers: () => [
        { id: 'macos', name: 'macOS', ready: true, languages: [] } as never,
      ],
      transcribe: () => Promise.resolve(null),
    },
    settings: () => ({ engine: null, vocabulary: [] }),
    locale: () => 'en',
    dir: freshDir('sound'),
    hear: async () => times,
  });
  setFileWords(words);
  if (times) {
    await words.words(file, {
      hear: true,
      signal: new AbortController().signal,
    });
  }
}

afterEach(() => setFileWords(null));

/** The plan the page would send for `edits` of `times`, `length` long. */
const planOf = (times: WordTimes, edits: WordEdits, length: number) =>
  cutPlanJson({
    spans: spansToKeep(times.words, edits, length),
    fixes: edits.fixes,
    print: wordsPrint(times),
  });

/** Runs Cut by Words on `file` with `values`, saving in a folder of its
 *  own. */
async function cut(file: string, values: Record<string, unknown>) {
  const out = freshDir('saved');
  const tools = new ToolQueue({
    handlers: new Map([['cut-by-words', handler as unknown as ToolHandler]]),
    getFfmpeg: (): ResolvedFfmpeg => ({
      dir: path.dirname(ffmpeg!),
      ffmpeg: ffmpeg!,
      ffprobe: ffprobe!,
      variant: 'lgpl',
      version: null,
    }),
    getOutputDir: () => out,
  });
  const [job] = tools.run('cut-by-words', { files: [file], links: [], values });
  const ended = await new Promise<ToolJob>((resolve) => {
    const check = () => {
      const now = tools.list().find((one) => one.id === job.id)!;
      if (now.status !== 'queued' && now.status !== 'running') {
        tools.off('job-updated', check);
        resolve(now);
      }
    };
    tools.on('job-updated', check);
    check();
  });
  return { job: ended, outputs: tools.outputsOf(job.id), out };
}

const near = (actual: number, expected: number, within: number) =>
  assert.ok(
    Math.abs(actual - expected) <= within,
    `${actual} is not within ${within} of ${expected}`,
  );

describe('Cut by Words, run', { skip: noFfmpeg ?? false }, () => {
  test('a video loses the words struck out, with subtitles to match', async () => {
    const file = made(10, 'video');
    const before = statSync(file);
    const times = wordsFor(10);
    await heard(file, times);
    let edits = strikeWords(noEdits(), 10, 3, 5);
    edits = fixWord(edits, times.words, 7, 'seven');
    const { job, outputs, out } = await cut(file, {
      cuts: planOf(times, edits, 10),
      subtitles: 'SRT',
    });
    assert.equal(job.status, 'done', String(job.error));
    assert.equal(outputs.length, 2);
    const [video, subtitles] = outputs;
    assert.match(path.basename(video), /^talk-cut.*\.mp4$/);
    assert.match(path.basename(subtitles), /^talk-cut.*\.srt$/);
    // Three words of a second each, with their pauses, are gone.
    const seconds = streamSeconds(video);
    near(seconds.video, 7, 0.25);
    near(seconds.audio, seconds.video, 0.1);
    const srt = readFileSync(subtitles, 'utf8');
    assert.ok(srt.includes('seven') && !srt.includes('word7'), srt);
    for (const gone of ['word3', 'word4', 'word5']) {
      assert.ok(!srt.includes(gone), srt);
    }
    assert.ok(srt.includes('word6'));
    // The original is as it was, and no work folder is left.
    const after = statSync(file);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.ok(
      !readdirSync(out).some((name) => name.startsWith(workFolderPrefix)),
    );
  });

  test('a sound file stays in its format, and 50 cuts keep its subtitles right', async () => {
    const file = made(120, 'wav');
    const times = wordsFor(120);
    await heard(file, times);
    let edits = noEdits();
    for (let index = 0; index < 50; index++) {
      edits = strikeWords(edits, 120, index * 2 + 1, index * 2 + 1);
    }
    const { job, outputs } = await cut(file, {
      cuts: planOf(times, edits, 120),
      subtitles: 'VTT',
    });
    assert.equal(job.status, 'done', String(job.error));
    const [sound, subtitles] = outputs;
    assert.match(sound, /\.wav$/);
    // Each of the 50 may keep a breath before the word after it.
    const length = streamSeconds(sound).audio;
    near(length, 70.5, 0.6);
    const vtt = readFileSync(subtitles, 'utf8');
    assert.match(vtt, /^WEBVTT/);
    assert.ok(!/word(1|3|99)\b/.test(vtt) && /word100\b/.test(vtt), vtt);
    // The last line ends with the cut file, give or take how long a line
    // is held.
    const ends = [...vtt.matchAll(/--> (\d+):(\d+):(\d+)\.(\d+)/g)].map(
      ([, h, m, s, ms]) => +h * 3600 + +m * 60 + +s + +ms / 1000,
    );
    assert.ok(ends.at(-1)! <= length + 0.2, String(ends.at(-1)));
  });

  test('with no subtitles asked for, only the cut file is saved', async () => {
    const file = made(4, 'wav');
    const times = wordsFor(4);
    await heard(file, times);
    const { job, outputs } = await cut(file, {
      cuts: planOf(times, strikeWords(noEdits(), 4, 1, 1), 4),
      subtitles: 'None',
    });
    assert.equal(job.status, 'done', String(job.error));
    assert.equal(outputs.length, 1);
  });

  test('words no longer at hand, or changed, save the cut without subtitles', async () => {
    const file = made(4, 'wav');
    const times = wordsFor(4);
    const cuts = planOf(times, strikeWords(noEdits(), 4, 1, 1), 4);
    await heard(file, null);
    const gone = await cut(file, { cuts, subtitles: 'SRT' });
    assert.equal(gone.job.status, 'done');
    assert.equal(gone.outputs.length, 1);
    assert.equal(gone.job.note, NO_WORDS);

    const other = wordsFor(4);
    other.words[2] = { ...other.words[2], text: 'else' };
    await heard(file, other);
    const changed = await cut(file, { cuts, subtitles: 'SRT' });
    assert.equal(changed.job.status, 'done');
    assert.equal(changed.outputs.length, 1);
    assert.equal(changed.job.note, WORDS_CHANGED);
  });

  test('a plan that can’t be read, or cuts nothing, is refused and saves nothing', async () => {
    const file = made(4, 'wav');
    for (const [cuts, problem] of [
      ['{"v":1}', PLAN_UNREADABLE],
      ['', PLAN_UNREADABLE],
      [
        cutPlanJson({
          spans: [{ start: 0, end: 4 }],
          fixes: new Map(),
          print: '00000000',
        }),
        NOTHING_STRUCK,
      ],
    ] as const) {
      const { job, outputs, out } = await cut(file, { cuts, subtitles: 'SRT' });
      assert.equal(job.status, 'failed');
      assert.equal(job.error, problem);
      assert.deepEqual(outputs, []);
      assert.deepEqual(readdirSync(out), []);
    }
  });

  test('a video with no sound has no words to cut by', async () => {
    const file = made(3, 'silent');
    const { job, outputs } = await cut(file, {
      cuts: planOf(wordsFor(3), strikeWords(noEdits(), 3, 1, 1), 3),
      subtitles: 'SRT',
    });
    assert.equal(job.status, 'failed');
    assert.equal(job.error, NO_SOUND);
    assert.deepEqual(outputs, []);
  });
});

describe('Cut by Words, offered', () => {
  test('opens its page, and refuses a file with no sound there', () => {
    assert.equal(launch.kind, 'editor');
    const refuses = launch.refuses!;
    assert.equal(
      refuses({ kind: 'video', audioTracks: 0 } as never),
      'This video has no sound',
    );
    assert.equal(
      refuses({ kind: 'audio', audioTracks: 0 } as never),
      'This file has no sound',
    );
  });

  test('is never ticked for an AI app, and is no recipe step', () => {
    assert.equal(exposureOf('cut-by-words').exposure, 'off');
    assert.ok('refused' in recipeUses['cut-by-words']);
  });
});
