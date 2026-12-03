// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  audioFit,
  previewLine,
  replaceAudioArgs,
  replaceAudioOutput,
  type ReplaceAudioPlan,
  wholeClock,
} from '../../../shared/media/replaceAudio';

describe('the preview line', () => {
  test('shorter audio: silence for the rest', () => {
    assert.equal(
      previewLine(185, 130, false),
      'Video 3:05 · Audio 2:10 · silence for the last 0:55',
    );
  });

  test('shorter audio with Loop to Fill: it repeats', () => {
    assert.equal(
      previewLine(185, 130, true),
      'Video 3:05 · Audio 2:10 · the audio repeats',
    );
  });

  test('longer audio: cut at the video’s end, looped or not', () => {
    for (const loop of [false, true]) {
      assert.equal(
        previewLine(185, 240, loop),
        'Video 3:05 · Audio 4:00 · the audio is cut at 3:05',
      );
    }
  });

  test('lengths within half a second are the same', () => {
    assert.equal(
      previewLine(60, 59.7, false),
      'Video 1:00 · Audio 1:00 · the same length',
    );
    assert.equal(audioFit(60, 60.4, true), 'same');
  });

  test('a length not known leaves out what follows from it', () => {
    assert.equal(previewLine(185, null, false), 'Video 3:05');
    assert.equal(previewLine(null, 130, false), 'Audio 2:10');
    assert.equal(previewLine(Number.NaN, 0, false), '');
    assert.equal(previewLine(-1, Infinity, true), '');
  });

  test('lengths to the second, with hours when there are any', () => {
    assert.equal(wholeClock(0), '0:00');
    assert.equal(wholeClock(59.6), '1:00');
    assert.equal(wholeClock(3725), '1:02:05');
    assert.equal(wholeClock(-3), '0:00');
  });
});

const plan = (more: Partial<ReplaceAudioPlan> = {}): ReplaceAudioPlan => ({
  video: 'file:/in/clip.mp4',
  audio: 'file:/in/song.m4a',
  videoSeconds: 10,
  loop: false,
  volume: 'Same',
  keepOriginal: false,
  videoHasAudio: true,
  ...more,
});

/** The value after `flag` in `args`, or undefined. */
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('the arguments', () => {
  test('the picture and the new sound, padded and cut at the video’s length', () => {
    const args = replaceAudioArgs(plan());
    assert.deepEqual(args.slice(0, 4), [
      '-i',
      'file:/in/clip.mp4',
      '-i',
      'file:/in/song.m4a',
    ]);
    assert.equal(
      after(args, '-filter_complex'),
      '[1:a:0]aresample=48000,apad[a]',
    );
    assert.deepEqual(
      args.filter((_, i) => args[i - 1] === '-map'),
      ['0:v:0', '[a]'],
    );
    assert.equal(after(args, '-t'), '10.000');
    assert.ok(args.includes('-shortest'));
  });

  test('Loop to Fill loops the audio input and doesn’t pad it', () => {
    const args = replaceAudioArgs(plan({ loop: true }));
    assert.deepEqual(args.slice(2, 6), [
      '-stream_loop',
      '-1',
      '-i',
      'file:/in/song.m4a',
    ]);
    assert.ok(!after(args, '-filter_complex').includes('apad'));
    assert.equal(after(args, '-t'), '10.000');
  });

  test('Volume changes only the new audio', () => {
    assert.match(
      after(replaceAudioArgs(plan({ volume: 'Louder' })), '-filter_complex'),
      /^\[1:a:0\]volume=6dB,/,
    );
    assert.match(
      after(replaceAudioArgs(plan({ volume: 'Quieter' })), '-filter_complex'),
      /^\[1:a:0\]volume=-6dB,/,
    );
  });

  test('Keep Original mixes the new audio 12 dB under the video’s own', () => {
    const filter = after(
      replaceAudioArgs(plan({ keepOriginal: true })),
      '-filter_complex',
    );
    assert.match(filter, /^\[1:a:0\]volume=-12dB,.*\[new\]/);
    assert.match(filter, /\[0:a:0\]aresample=48000\[old\]/);
    assert.match(filter, /amix=inputs=2:duration=longest:normalize=0\[a\]$/);
    // Louder and kept: 6 dB up, 12 down.
    assert.match(
      after(
        replaceAudioArgs(plan({ keepOriginal: true, volume: 'Louder' })),
        '-filter_complex',
      ),
      /volume=-6dB/,
    );
  });

  test('Keep Original with a video that has no sound is the new audio alone', () => {
    const filter = after(
      replaceAudioArgs(plan({ keepOriginal: true, videoHasAudio: false })),
      '-filter_complex',
    );
    assert.equal(filter, '[1:a:0]aresample=48000,apad[a]');
  });

  test('a length too small for plain digits is still written in them', () => {
    assert.equal(
      after(replaceAudioArgs(plan({ videoSeconds: 1e-7 })), '-t'),
      '0.000',
    );
  });

  test('a video whose length can’t be read ends with its picture', () => {
    const args = replaceAudioArgs(plan({ videoSeconds: null }));
    assert.ok(args.includes('-shortest'));
    assert.ok(!args.includes('-t'));
  });
});

describe('the output', () => {
  test('MP4, MOV and M4V keep their container and picture', () => {
    for (const ext of ['mp4', 'MOV', 'm4v']) {
      assert.deepEqual(replaceAudioOutput(ext, 'h264'), {
        ext: ext.toLowerCase(),
        copy: true,
        note: null,
      });
    }
    // Whatever their picture is in: it came from that container.
    assert.equal(replaceAudioOutput('mov', 'prores').copy, true);
  });

  test('others become MP4, saying so', () => {
    assert.deepEqual(replaceAudioOutput('mkv', 'h264'), {
      ext: 'mp4',
      copy: true,
      note: 'Saved as MP4 (the video was MKV).',
    });
  });

  test('a picture MP4 can’t hold is converted, saying so', () => {
    assert.deepEqual(replaceAudioOutput('webm', 'vp8'), {
      ext: 'mp4',
      copy: false,
      note: 'Saved as MP4 (the video was WEBM), with its picture converted to H.264.',
    });
  });
});
