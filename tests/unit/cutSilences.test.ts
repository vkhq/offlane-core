// SPDX-License-Identifier: GPL-3.0-or-later
// Cut Silences, run through the queue with FFmpeg where it is here: a
// video's pauses shortened with its picture and sound cut alike, a sound
// file kept in its format, "um" cut from a fake Whisper's words, and
// "um" refused, before any work, where only macOS's engine is there.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

import type { ResolvedFfmpeg } from '../../src/engine/binaries';
import { Engines, setEngines } from '../../src/engines';
import type { HelperRun } from '../../src/helper/run';
import { readLoudness, UNREADABLE_SOUND } from '../../src/media/loudness';
import { workFolderPrefix } from '../../src/tools/output';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import type { HelperRequests } from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';
import { FILLERS_NEED_WHISPER } from '../../shared/media/silences';
import { recipeUses } from '../../shared/recipes/tools';
import { exposureOf } from '../../shared/core/exposure';
import { defaultValues, isShown, type ToolJob } from '../../shared/tools';
import handler, {
  NO_FILLERS,
  NO_SOUND,
} from '../../tools/video/cut-silences/handler';
import launch from '../../tools/video/cut-silences/launch';
import { options } from '../../tools/video/cut-silences/options';
import { ffmpeg, ffprobe, noFfmpeg, probe } from '../fixtures/media';
import { freshDir } from '../fixtures/texts';

/** A tone where `sounds` says, in seconds, and silence between, `seconds`
 *  long in all: as a WAV, or as a video with that sound. */
function made(
  sounds: readonly (readonly [number, number])[],
  seconds: number,
  kind: 'video' | 'wav',
): string {
  const loud = sounds.map(([from, to]) => `between(t,${from},${to})`).join('+');
  const out = path.join(
    freshDir('cut-silences'),
    kind === 'video' ? 'talk.mp4' : 'talk.wav',
  );
  const sound = `sine=frequency=440:sample_rate=48000:duration=${seconds},volume='if(${loud},0.5,0)':eval=frame`;
  const result = spawnSync(ffmpeg!, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...(kind === 'video'
      ? [
          '-f',
          'lavfi',
          '-i',
          `testsrc=duration=${seconds}:size=160x120:rate=25`,
        ]
      : []),
    '-f',
    'lavfi',
    '-i',
    sound,
    ...(kind === 'video'
      ? ['-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-b:a', '96k']
      : ['-c:a', 'pcm_s16le']),
    '-shortest',
    out,
  ]);
  assert.equal(result.status, 0, String(result.stderr));
  return out;
}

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

/** Runs Cut Silences on `file` with `values`, saving in a folder of its
 *  own. */
async function cut(file: string, values: Record<string, unknown>) {
  const out = freshDir('saved');
  const tools = new ToolQueue({
    handlers: new Map([['cut-silences', handler as unknown as ToolHandler]]),
    getFfmpeg: (): ResolvedFfmpeg => ({
      dir: path.dirname(ffmpeg!),
      ffmpeg: ffmpeg!,
      ffprobe: ffprobe!,
      variant: 'lgpl',
      version: null,
    }),
    getOutputDir: () => out,
  });
  const [job] = tools.run('cut-silences', { files: [file], links: [], values });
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

/** A Mac whose helper answered, with macOS's speech engine ready. */
const speechMac: MacState = {
  status: 'known',
  capabilities: {
    macos: '15.5',
    text: { available: false, languages: [] },
    subject: { available: false },
    speech: { available: true, languages: ['en-US'], installed: ['en-US'] },
    translation: { available: false, languages: [] },
    model: { availability: 'unsupported-os', contextSize: null },
  },
};

/** Engines with macOS's speech ready, and Whisper Small downloaded with
 *  `whisper` running it, if given. */
function enginesWith(whisper?: HelperRun) {
  setEngines(
    new Engines({
      tools: [],
      mac: () => speechMac,
      run: () => Promise.reject(new Error('macOS’s engine isn’t used here.')),
      installed: (id) =>
        whisper && ['whisper-cpp', 'whisper-small'].includes(id) ? 1000 : null,
      downloaded: (id) => (whisper && id === 'whisper-small' ? whisper : null),
    }),
  );
}

afterEach(() => setEngines(null));

describe('Cut Silences, its options', () => {
  test('cut pauses only by default, with Language shown for “um” and “uh”', () => {
    const values = defaultValues(options);
    assert.equal(values.fillers, false);
    assert.equal(values.shortest, 0.5);
    assert.equal(values.leave, 0.25);
    assert.ok(!isShown(options, 'language', values));
    assert.ok(!isShown(options, 'fillersAbout', values));
    const on = { ...values, fillers: true };
    assert.ok(isShown(options, 'language', on));
    assert.ok(isShown(options, 'fillersAbout', on));
    assert.match(options.fillersAbout.value, /macOS’s speech engine/);
  });

  test('can be a recipe step, and offered to AI apps', () => {
    assert.deepEqual(recipeUses['cut-silences'], { makes: 'same' });
    assert.equal(exposureOf('cut-silences').exposure, 'on');
  });

  test('the launcher won’t run it on a file with no sound', () => {
    const facts = { kind: 'video', audioTracks: 0 } as never;
    assert.equal(launch.refuses?.(facts), 'This video has no sound');
    assert.equal(
      launch.refuses?.({ kind: 'audio', audioTracks: 1 } as never),
      null,
    );
  });
});

describe('Cut Silences, run', { skip: noFfmpeg ?? false }, () => {
  test('a video’s pauses are shortened, its picture and sound cut alike', async () => {
    // Sound 0–1, 2–3.5 and 5.5–6.5: pauses of 1 s and 2 s.
    const file = made(
      [
        [0, 1],
        [2, 3.5],
        [5.5, 6.5],
      ],
      6.5,
      'video',
    );
    const { job, outputs, out } = await cut(file, {
      shortest: 0.5,
      leave: 0.2,
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(outputs.length, 1);
    assert.equal(path.extname(outputs[0]), '.mp4');
    assert.match(path.basename(outputs[0]), /^talk-cut/);
    // 0.8 s and 1.8 s go: 3.9 s are left.
    const lengths = streamSeconds(outputs[0]);
    near(lengths.video, 3.9, 0.12);
    near(lengths.audio, 3.9, 0.12);
    // The sound may run on by a frame or two of its encoder's at the end.
    near(lengths.video, lengths.audio, 0.1);
    assert.match(job.note ?? '', /^Cut 2 pauses: 3 s in all\.$/);
    assert.deepEqual(
      readdirSync(out).filter((name) => name.startsWith(workFolderPrefix)),
      [],
    );
  });

  test('a sound file comes back in its own format', async () => {
    const file = made(
      [
        [0, 1],
        [3, 4],
      ],
      4,
      'wav',
    );
    const { job, outputs } = await cut(file, { shortest: 0.5, leave: 0 });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(path.extname(outputs[0]), '.wav');
    const facts = probe(outputs[0]);
    assert.equal(facts.audio?.codec, 'pcm_s16le');
    near(facts.seconds, 2, 0.08);
  });

  test('music, with no pauses to tell, is left whole and says so', async () => {
    const file = made([[0, 3]], 3, 'wav');
    const { job, outputs } = await cut(file, { shortest: 0.5, leave: 0.2 });
    assert.equal(job.status, 'done', job.error ?? '');
    near(probe(outputs[0]).seconds, 3, 0.05);
    assert.match(job.note ?? '', /No pauses could be told/);
  });

  test('a video with no sound is refused, with no file left', async () => {
    const out = freshDir('silent');
    const silent = path.join(out, 'silent.mp4');
    spawnSync(ffmpeg!, [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=160x120:rate=25',
      '-c:v',
      'mpeg4',
      silent,
    ]);
    const { job, outputs } = await cut(silent, { shortest: 0.5, leave: 0.2 });
    assert.equal(job.status, 'failed');
    assert.equal(job.error, NO_SOUND);
    assert.deepEqual(outputs, []);
  });

  test('“um” and “uh” are refused before any work where only macOS’s engine is there', async () => {
    enginesWith();
    const file = made([[0, 2]], 2, 'wav');
    const { job, outputs, out } = await cut(file, {
      shortest: 0.5,
      leave: 0.2,
      fillers: true,
    });
    assert.equal(job.status, 'failed');
    assert.equal(job.error, FILLERS_NEED_WHISPER);
    assert.deepEqual(outputs, []);
    assert.deepEqual(readdirSync(out), []);
  });

  test('“um” is cut from Whisper’s words, which it was told to listen for', async () => {
    const asked: HelperRequests['transcribe'][] = [];
    const whisper = ((command, request, runOptions) => {
      assert.equal(command, 'transcribe');
      const heard = request as HelperRequests['transcribe'];
      asked.push(heard);
      runOptions?.onWords?.([
        { text: 'Well', start: 0, end: 1 },
        { text: 'um,', start: 1.3, end: 1.7 },
        { text: 'then.', start: 2, end: 3 },
      ]);
      return Promise.resolve({ language: 'en', seconds: 3 });
    }) as HelperRun;
    enginesWith(whisper);
    // "Well" 0–1, "um" 1.3–1.7, "then" 2–3: no pause long enough to cut.
    const file = made(
      [
        [0, 1],
        [1.3, 1.7],
        [2, 3],
      ],
      3,
      'wav',
    );
    const { job, outputs } = await cut(file, {
      shortest: 0.5,
      leave: 0.2,
      fillers: true,
      language: 'English',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].language, 'en');
    assert.equal(asked[0].words, true);
    assert.ok(asked[0].vocabulary?.includes('um'));
    // The "um" and the pause after it go: about 0.7 s.
    near(probe(outputs[0]).seconds, 2.3, 0.12);
    assert.match(job.note ?? '', /^Cut 1 “um” and “uh”: 1 s in all\.$/);
  });

  test('a recording with no “um” in it says none was heard', async () => {
    enginesWith(((_command, _request, runOptions) => {
      runOptions?.onWords?.([{ text: 'Hello', start: 0, end: 1 }]);
      return Promise.resolve({ language: 'en', seconds: 1 });
    }) as HelperRun);
    const file = made([[0, 1]], 1.5, 'wav');
    const { job } = await cut(file, {
      shortest: 0.5,
      leave: 0.2,
      fillers: true,
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.ok(job.note?.endsWith(NO_FILLERS), job.note ?? '');
  });
});

describe('reading how loud a file is', { skip: noFfmpeg ?? false }, () => {
  test('gives a level each few milliseconds, quiet where the file is', async () => {
    const file = made([[0, 1]], 2, 'wav');
    const loudness = (await readLoudness(ffmpeg!, file))!;
    assert.equal(loudness.rate, 200);
    near(loudness.levels.length / loudness.rate, 2, 0.01);
    // FFmpeg's tone is an eighth of full scale, here at half of that.
    assert.ok(loudness.levels[100] > 0.03);
    assert.ok(loudness.levels[300] < 0.001);
  });

  test('a file with no sound has none, and one that can’t be read says so', async () => {
    const out = freshDir('no-sound');
    const silent = path.join(out, 'picture.mp4');
    spawnSync(ffmpeg!, [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=160x120:rate=25',
      '-c:v',
      'mpeg4',
      silent,
    ]);
    assert.equal(await readLoudness(ffmpeg!, silent), null);
    await assert.rejects(
      readLoudness(ffmpeg!, path.join(out, 'gone.wav')),
      new Error(UNREADABLE_SOUND),
    );
    await assert.rejects(
      readLoudness(path.join(out, 'no-ffmpeg'), silent),
      new Error(UNREADABLE_SOUND),
    );
  });

  test('stops when told to', async () => {
    const file = made([[0, 30]], 30, 'wav');
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(
      readLoudness(ffmpeg!, file, { signal: stop.signal }),
      /Cancelled/,
    );
    const later = new AbortController();
    const reading = readLoudness(ffmpeg!, file, {
      signal: later.signal,
      seconds: 30,
      onProgress: () => later.abort(),
    });
    await assert.rejects(reading, /Cancelled/);
  });
});
