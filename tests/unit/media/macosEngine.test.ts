// SPDX-License-Identifier: GPL-3.0-or-later
// Replace Audio, Burn In Subtitles and Record Audio run on macOS's engine,
// through the queue as the app runs them: the first two on the fake Mac
// helper (which writes "video" where it is told to), Record Audio on a
// fake afconvert that copies the take and writes down what it was asked.
// Lengths and sound are read by macOS on its engine (the fake helper's
// probe-media), so no FFmpeg is needed but where FFmpeg runs or makes the
// files: those tests skip, saying why, where there is none.
import assert from 'node:assert/strict';
import {
  copyFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import { Engines, setEngines } from '../../../main/engines';
import { HelperRunner } from '../../../main/helper/run';
import { setAfconvert } from '../../../main/media/afconvert';
import { type ToolHandler, ToolQueue } from '../../../main/tools/queue';
import { Recordings } from '../../../main/tools/recordings';
import { localOwner } from '../../../shared/core/owner';
import { MACOS } from '../../../shared/engines';
import type { MacState } from '../../../shared/helper/reasons';
import {
  WAV_HEADER_BYTES,
  pcm16,
  wavFormatOf,
  wavHeader,
  wavType,
} from '../../../shared/media/wav';
import type { ToolJob } from '../../../shared/tools';
import recordAudio from '../../../tools/audio/record-audio/handler';
import burnInSubtitles from '../../../tools/video/burn-in-subtitles/handler';
import replaceAudio from '../../../tools/video/replace-audio/handler';
import { knownMac } from '../../fixtures/engines';
import {
  clip,
  ffmpeg,
  ffprobe,
  noFfmpeg,
  probe,
  tone,
} from '../../fixtures/media';
import { freshDir, srt } from '../../fixtures/texts';

const fakeHelper = path.resolve(__dirname, '../../fakes/helper.mjs');

const handlers = new Map<string, ToolHandler>([
  ['replace-audio', replaceAudio as unknown as ToolHandler],
  ['burn-in-subtitles', burnInSubtitles as unknown as ToolHandler],
  ['record-audio', recordAudio as unknown as ToolHandler],
]);

/** The app's engines for the three tools, on the fake helper. */
function useEngines(env: Record<string, string>, mac: MacState = knownMac) {
  const runner = new HelperRunner({
    program: () => ({ file: process.execPath, args: [fakeHelper] }),
    env,
  });
  const engines = new Engines({
    tools: [
      { id: 'replace-audio', name: 'Replace Audio', area: 'media' },
      { id: 'burn-in-subtitles', name: 'Burn In Subtitles', area: 'media' },
      { id: 'record-audio', name: 'Record Audio', area: 'media' },
    ],
    mac: () => mac,
    run: (command, request, options) => runner.run(command, request, options),
    // The Media toolkit is installed.
    toolkit: () => ({ installed: 0, offered: null }),
  });
  setEngines(engines);
  return { engines, runner };
}

let current: ReturnType<typeof useEngines> | null = null;
afterEach(() => {
  setEngines(null);
  setAfconvert(null);
  current?.runner.stop();
  current = null;
});

/** A queue that runs the three tools, saving into a fresh folder. */
function queueFor(env: Record<string, string> = {}, mac?: MacState) {
  current = useEngines(env, mac);
  const engines = current.engines;
  const out = freshDir('saved');
  const queue = new ToolQueue({
    handlers,
    getFfmpeg: () =>
      ffmpeg && ffprobe
        ? {
            dir: path.dirname(ffmpeg),
            ffmpeg,
            ffprobe,
            variant: 'lgpl',
            version: null,
          }
        : null,
    getOutputDir: () => out,
    engineOffers: (id) => engines.offersFor(id),
  });
  return { queue, out };
}

/** The job's end, however it ends. */
function ended(queue: ToolQueue, id: string): Promise<ToolJob> {
  return new Promise((resolve) => {
    const look = () => {
      const job = queue.list().find((one) => one.id === id)!;
      if (['done', 'failed', 'cancelled'].includes(job.status)) {
        queue.off('job-updated', look);
        resolve(job);
      }
    };
    queue.on('job-updated', look);
    look();
  });
}

/** What the fake helper was asked, from its log. */
function asked(log: string) {
  return everything(log).filter(
    // Measuring each file comes first, and is looked at on its own below.
    ({ command }) => command !== 'probe-media',
  );
}

/** Everything the fake helper was asked, in order, from its log. */
function everything(log: string) {
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      const space = line.indexOf(' ');
      return {
        command: line.slice(0, space),
        request: JSON.parse(line.slice(space + 1)) as Record<string, unknown>,
      };
    });
}

/** The files in a folder, but the work folders the queue makes and
 *  removes as it goes. */
const filesIn = (dir: string) =>
  readdirSync(dir).filter((name) => !name.startsWith('.offlane-work-'));

describe('Replace Audio on macOS’s engine', { skip: noFfmpeg ?? false }, () => {
  const values = (more: Record<string, unknown> = {}) => ({
    engine: MACOS,
    loopToFill: false,
    volume: 'Same',
    keepOriginal: false,
    ...more,
  });

  test('the helper makes it, from the files and choices given', async () => {
    const log = path.join(freshDir('log'), 'helper.log');
    const { queue, out } = queueFor({ FAKE_HELPER_LOG: log });
    const video = clip({ seconds: 2 });
    const audio = tone(1);
    const [job] = queue.run('replace-audio', {
      files: [video],
      links: [],
      values: values({
        volume: 'Quieter',
        keepOriginal: true,
        loopToFill: true,
      }),
      attachments: { audio },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(filesIn(out), ['clip-new-audio.mp4']);
    assert.equal(
      readFileSync(path.join(out, 'clip-new-audio.mp4'), 'utf8'),
      'video',
    );
    // Both files measured by macOS, then the video made.
    assert.deepEqual(
      everything(log).map(({ command, request }) =>
        command === 'probe-media' ? request.file : command,
      ),
      [video, audio, 'replace-audio'],
    );
    const [{ command, request }] = asked(log);
    assert.equal(command, 'replace-audio');
    assert.equal(request.video, video);
    assert.equal(request.audio, audio);
    assert.equal(request.loop, true);
    assert.equal(request.keepOriginal, true);
    assert.equal(request.gain, 0.126);
    // Made in a folder of the run's own, never at the name it is saved as.
    assert.notEqual(path.dirname(String(request.out)), out);
    assert.ok(path.isAbsolute(String(request.out)));
  });

  test('files whose names hold a line break are given as plain links', async () => {
    const log = path.join(freshDir('log'), 'helper.log');
    const { queue, out } = queueFor({ FAKE_HELPER_LOG: log });
    const dir = freshDir('odd names');
    const video = path.join(dir, 'Holiday\nclip.mp4');
    const audio = path.join(dir, 'song\n1.m4a');
    copyFileSync(clip({ seconds: 2 }), video);
    copyFileSync(tone(1), audio);
    const [job] = queue.run('replace-audio', {
      files: [video],
      links: [],
      values: values(),
      attachments: { audio },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(filesIn(out), ['Holiday\nclip-new-audio.mp4']);
    const [{ request }] = asked(log);
    assert.equal(path.basename(String(request.video)), 'file-0.mp4');
    assert.equal(path.basename(String(request.audio)), 'file-1.m4a');
    // The links are gone with the run; the files are where they were.
    assert.equal(existsSync(String(request.video)), false);
    assert.deepEqual(readdirSync(dir).sort(), [
      'Holiday\nclip.mp4',
      'song\n1.m4a',
    ]);
  });

  test('a MOV stays a MOV', async () => {
    const { queue, out } = queueFor();
    const [job] = queue.run('replace-audio', {
      files: [clip({ format: 'mov' })],
      links: [],
      values: values(),
      attachments: { audio: tone(1) },
    });
    assert.equal((await ended(queue, job.id)).status, 'done');
    assert.deepEqual(filesIn(out), ['clip-new-audio.mov']);
  });

  test('a file macOS can’t read is refused before it starts, in words', () => {
    const { queue } = queueFor();
    assert.throws(
      () =>
        queue.run('replace-audio', {
          files: [clip({ format: 'mkv' })],
          links: [],
          values: values(),
          attachments: { audio: tone(1) },
        }),
      { message: 'macOS can’t read MKV: use FFmpeg.' },
    );
  });

  test('with no engine chosen, such a file goes to FFmpeg', async () => {
    const log = path.join(freshDir('log'), 'helper.log');
    const { queue, out } = queueFor({ FAKE_HELPER_LOG: log });
    const [job] = queue.run('replace-audio', {
      files: [clip({ format: 'mkv' })],
      links: [],
      values: values({ engine: '' }),
      attachments: { audio: tone(1) },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(filesIn(out), ['clip-new-audio.mp4']);
    assert.equal(existsSync(log), false, 'the helper was never asked');
    assert.equal(
      probe(path.join(out, 'clip-new-audio.mp4')).audio?.codec,
      'aac',
    );
  });

  test('Louder is FFmpeg’s only', () => {
    const { queue } = queueFor();
    assert.throws(
      () =>
        queue.run('replace-audio', {
          files: [clip()],
          links: [],
          values: values({ volume: 'Louder' }),
          attachments: { audio: tone(1) },
        }),
      /Louder can’t be made with macOS’s engine/,
    );
  });

  test('what the helper couldn’t read is said, and nothing is left', async () => {
    const { queue, out } = queueFor({
      FAKE_HELPER: 'error',
      FAKE_HELPER_ERROR: 'unreadable',
    });
    const [job] = queue.run('replace-audio', {
      files: [clip()],
      links: [],
      values: values(),
      attachments: { audio: tone(1) },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'failed');
    // Said as it measures the video, before anything is made.
    assert.equal(done.error, 'macOS can’t read clip.mp4.');
    assert.deepEqual(readdirSync(out), []);
  });

  test('cancelled, nothing is left', async () => {
    const { queue, out } = queueFor({
      FAKE_HELPER: 'slow',
      FAKE_HELPER_STEP_MS: '400',
    });
    const [job] = queue.run('replace-audio', {
      files: [clip()],
      links: [],
      values: values(),
      attachments: { audio: tone(1) },
    });
    // Once the helper has started.
    await new Promise<void>((resolve) => {
      const look = () => {
        const now = queue.list().find((one) => one.id === job.id)!;
        if ((now.progress ?? 0) > 5) {
          queue.off('job-updated', look);
          resolve();
        }
      };
      queue.on('job-updated', look);
    });
    queue.cancel(job.id);
    assert.equal((await ended(queue, job.id)).status, 'cancelled');
    assert.deepEqual(readdirSync(out), []);
  });
});

describe(
  'Burn In Subtitles on macOS’s engine',
  { skip: noFfmpeg ?? false },
  () => {
    const values = (more: Record<string, unknown> = {}) => ({
      engine: MACOS,
      subtitles: 'From File',
      textSize: 'Large',
      style: 'Outline',
      ...more,
    });
    const subtitles = (name: string, text: string) => {
      const file = path.join(freshDir('subs'), name);
      writeFileSync(file, text);
      return file;
    };

    test('the helper draws the run’s own copy of the cues', async () => {
      const log = path.join(freshDir('log'), 'helper.log');
      const { queue, out } = queueFor({ FAKE_HELPER_LOG: log });
      const file = subtitles('film: “one”.srt', srt());
      const [job] = queue.run('burn-in-subtitles', {
        files: [clip({ seconds: 4 })],
        links: [],
        values: values(),
        attachments: { subtitleFile: file },
      });
      const done = await ended(queue, job.id);
      assert.equal(done.status, 'done', done.error ?? '');
      assert.deepEqual(filesIn(out), ['clip-subtitled.mp4']);
      const [{ command, request }] = asked(log);
      assert.equal(command, 'burn-subtitles');
      assert.equal(request.size, 0.07);
      // A copy under a plain name, gone with the run.
      assert.notEqual(request.subtitles, file);
      assert.equal(path.basename(String(request.subtitles)), 'subtitles.srt');
      assert.equal(existsSync(String(request.subtitles)), false);
    });

    test('a video whose name holds a line break is given as a plain link', async () => {
      const log = path.join(freshDir('log'), 'helper.log');
      const { queue, out } = queueFor({ FAKE_HELPER_LOG: log });
      const video = path.join(freshDir('odd name'), 'Talk\n2.mp4');
      copyFileSync(clip({ seconds: 4 }), video);
      const [job] = queue.run('burn-in-subtitles', {
        files: [video],
        links: [],
        values: values(),
        attachments: { subtitleFile: subtitles('talk.srt', srt()) },
      });
      const done = await ended(queue, job.id);
      assert.equal(done.status, 'done', done.error ?? '');
      assert.deepEqual(filesIn(out), ['Talk\n2-subtitled.mp4']);
      const [{ request }] = asked(log);
      assert.equal(path.basename(String(request.video)), 'file-0.mp4');
      assert.equal(existsSync(String(request.video)), false);
    });

    test('an ASS file, or the Box style, is FFmpeg’s only', () => {
      const { queue } = queueFor();
      const video = clip({ seconds: 4 });
      assert.throws(
        () =>
          queue.run('burn-in-subtitles', {
            files: [video],
            links: [],
            values: values(),
            attachments: { subtitleFile: subtitles('a.ass', 'x') },
          }),
        { message: 'macOS can’t read ASS: use FFmpeg.' },
      );
      assert.throws(
        () =>
          queue.run('burn-in-subtitles', {
            files: [video],
            links: [],
            values: values({ style: 'Box' }),
            attachments: { subtitleFile: subtitles('a.srt', srt()) },
          }),
        /Box can’t be made with macOS’s engine/,
      );
    });
  },
);

describe('Record Audio on macOS’s engine', () => {
  const when = new Date(2026, 10, 20, 10, 42, 7);
  const mono = { sampleRate: 48_000, channels: 1 };

  /** A second of a 440 Hz tone, as the page sends it: a piece at a time. */
  function take(recordings = new Recordings(freshDir('recordings'))) {
    const id = recordings.begin(localOwner(1), wavType(mono), when);
    const samples = new Float32Array(48_000).map((_, i) =>
      Math.sin((2 * Math.PI * 440 * i) / 48_000),
    );
    for (let at = 0; at < samples.length; at += 4800) {
      recordings.append(
        localOwner(1),
        id,
        pcm16([samples.subarray(at, at + 4800)]),
      );
    }
    return recordings.finish(localOwner(1), id);
  }

  /** A fake afconvert that writes its arguments into a log and copies its
   *  input to its output; or, `failing`, makes nothing and says so. */
  function fakeAfconvert(failing = false) {
    const dir = freshDir('afconvert');
    const log = path.join(dir, 'args.log');
    const program = path.join(dir, 'afconvert');
    writeFileSync(
      program,
      failing
        ? '#!/bin/sh\necho "Error: no" >&2\nexit 1\n'
        : [
            '#!/bin/sh',
            `for arg in "$@"; do printf '%s\\n' "$arg"; done > '${log}'`,
            'n=$#; i=0',
            'for arg in "$@"; do i=$((i+1))',
            '  [ $i -eq $((n-1)) ] && from="$arg"',
            '  [ $i -eq $n ] && to="$arg"',
            'done',
            'cp "$from" "$to"',
            '',
          ].join('\n'),
    );
    chmodSync(program, 0o755);
    setAfconvert(program);
    return () => readFileSync(log, 'utf8').trim().split('\n');
  }

  test('the take is a whole WAV, its lengths put right', () => {
    const saved = take();
    assert.equal(
      path.basename(saved.path),
      'Recording 2026-11-20 at 10.42.07.wav',
    );
    const bytes = readFileSync(saved.path);
    assert.equal(bytes.byteLength, WAV_HEADER_BYTES + 96_000);
    assert.ok(
      Buffer.from(wavHeader(mono, 96_000)).equals(
        bytes.subarray(0, WAV_HEADER_BYTES),
      ),
    );
    if (!noFfmpeg) {
      const facts = probe(saved.path);
      assert.equal(facts.audio?.codec, 'pcm_s16le');
      assert.ok(Math.abs(facts.seconds - 1) < 0.01, `${facts.seconds} s`);
    }
  });

  test('M4A at the Quality’s bitrate, halved for one channel', async () => {
    const args = fakeAfconvert();
    const saved = take();
    const { queue, out } = queueFor();
    for (const [quality, bitrate] of [
      ['High', '128000'],
      ['Low', '48000'],
    ]) {
      const [job] = queue.run('record-audio', {
        files: [saved.path],
        links: [],
        values: { engine: MACOS, format: 'M4A', quality },
      });
      const done = await ended(queue, job.id);
      assert.equal(done.status, 'done', done.error ?? '');
      const given = args();
      assert.deepEqual(given.slice(0, 8), [
        '-f',
        'm4af',
        '-d',
        'aac',
        '-b',
        bitrate,
        '-q',
        '127',
      ]);
      assert.equal(given[8], saved.path);
    }
    assert.deepEqual(filesIn(out).sort(), [
      'Recording 2026-11-20 at 10.42.07 (2).m4a',
      'Recording 2026-11-20 at 10.42.07.m4a',
    ]);
  });

  test('WAV, whatever the quality says', async () => {
    const args = fakeAfconvert();
    const saved = take();
    const { queue, out } = queueFor();
    const [job] = queue.run('record-audio', {
      files: [saved.path],
      links: [],
      values: { engine: MACOS, format: 'WAV', quality: 'Low' },
    });
    assert.equal((await ended(queue, job.id)).status, 'done');
    assert.deepEqual(args().slice(0, 4), ['-f', 'WAVE', '-d', 'LEI16']);
    const made = path.join(out, 'Recording 2026-11-20 at 10.42.07.wav');
    assert.deepEqual(
      wavFormatOf(readFileSync(made).subarray(0, WAV_HEADER_BYTES)),
      mono,
    );
  });

  test('MP3, or an older take afconvert can’t read, is refused in words', () => {
    fakeAfconvert();
    const { queue } = queueFor();
    assert.throws(
      () =>
        queue.run('record-audio', {
          files: [take().path],
          links: [],
          values: { engine: MACOS, format: 'MP3', quality: 'High' },
        }),
      /MP3 can’t be made with macOS’s engine/,
    );
    const old = path.join(
      freshDir('old'),
      'Recording 2026-11-19 at 09.00.00.webm',
    );
    writeFileSync(old, 'webm');
    assert.throws(
      () =>
        queue.run('record-audio', {
          files: [old],
          links: [],
          values: { engine: MACOS, format: 'M4A', quality: 'High' },
        }),
      { message: 'macOS can’t read WEBM: use FFmpeg.' },
    );
  });

  test('afconvert failing is said, and nothing is left', async () => {
    fakeAfconvert(true);
    const { queue, out } = queueFor();
    const [job] = queue.run('record-audio', {
      files: [take().path],
      links: [],
      values: { engine: MACOS, format: 'M4A', quality: 'High' },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'failed');
    assert.equal(
      done.error,
      'macOS couldn’t convert the recording. Try FFmpeg.',
    );
    assert.deepEqual(readdirSync(out), []);
  });

  test(
    'the Mac not known yet: FFmpeg saves it',
    { skip: noFfmpeg ?? false },
    async () => {
      const { queue, out } = queueFor({}, { status: 'unknown' });
      const [job] = queue.run('record-audio', {
        files: [take().path],
        links: [],
        values: { engine: '', format: 'MP3', quality: 'Low' },
      });
      const done = await ended(queue, job.id);
      assert.equal(done.status, 'done', done.error ?? '');
      assert.equal(probe(path.join(out, filesIn(out)[0])).audio?.codec, 'mp3');
    },
  );
});

describe('a WAV take on disk', () => {
  const stereo = { sampleRate: 44_100, channels: 2 };
  after(() => setAfconvert(null));

  test('pieces come in whole samples', () => {
    const recordings = new Recordings(freshDir('recordings'));
    const id = recordings.begin(localOwner(1), wavType(stereo));
    assert.throws(
      () => recordings.append(localOwner(1), id, new Uint8Array(6)),
      /Invalid recording/,
    );
    recordings.append(localOwner(1), id, new Uint8Array(8));
  });

  test('a WAV type with no format, or an odd one, is refused', () => {
    const recordings = new Recordings(freshDir('recordings'));
    for (const type of ['audio/wav', 'audio/wav;rate=48000;channels=6']) {
      assert.throws(
        () => recordings.begin(localOwner(1), type),
        /can't save that kind/,
      );
    }
  });

  test('one with nothing after its header is empty', () => {
    const recordings = new Recordings(freshDir('recordings'));
    const id = recordings.begin(localOwner(1), wavType(stereo));
    assert.throws(() => recordings.finish(localOwner(1), id), /empty/);
  });

  test('one a crash cut off mid-sample is kept, put right', () => {
    const dir = freshDir('recordings');
    const before = new Recordings(dir);
    const id = before.begin(localOwner(1), wavType(stereo));
    before.append(localOwner(1), id, new Uint8Array(400).fill(1));
    // The crash: a piece half written, and the app gone.
    const folder = path.join(dir, id);
    const [name] = readdirSync(folder).filter((one) => one.endsWith('.wav'));
    writeFileSync(path.join(folder, name), new Uint8Array(3), { flag: 'a' });

    const after = new Recordings(dir);
    after.recover();
    const left = after.leftover(localOwner(2));
    assert.ok(left);
    const saved = after.finish(localOwner(2), left.id);
    const bytes = readFileSync(saved.path);
    assert.equal(bytes.byteLength, WAV_HEADER_BYTES + 400);
    assert.ok(
      Buffer.from(wavHeader(stereo, 400)).equals(
        bytes.subarray(0, WAV_HEADER_BYTES),
      ),
    );
  });

  test('one left with nothing in it isn’t offered', () => {
    const dir = freshDir('recordings');
    new Recordings(dir).begin(localOwner(1), wavType(stereo));
    const after = new Recordings(dir);
    after.recover();
    assert.equal(after.leftover(localOwner(1)), null);
    assert.deepEqual(readdirSync(dir), []);
  });
});
