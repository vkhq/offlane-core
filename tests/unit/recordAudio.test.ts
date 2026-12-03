// Record Audio: a recording, written a piece at a time as the page sends
// it, becomes a file in the format chosen. The take is made by FFmpeg as
// the page's recorder makes it (WebM with Opus, written live, with no
// length in it), so these skip, saying why, where there is no FFmpeg or it
// can't make Opus.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync, truncateSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import type { ResolvedFfmpeg } from '../../main/engine/binaries';
import { type ToolHandler, ToolQueue } from '../../main/tools/queue';
import { Recordings } from '../../main/tools/recordings';
import { localOwner } from '../../shared/core/owner';
import { type ToolJob, isShown } from '../../shared/tools';
import handler from '../../tools/audio/record-audio/handler';
import { options } from '../../tools/audio/record-audio/options';
import {
  qualityKbps,
  recordingKbps,
} from '../../tools/audio/record-audio/quality';
import { ffmpegEngines } from '../fixtures/engines';
import { ffmpeg, ffprobe, noFfmpeg, probe } from '../fixtures/media';
import { freshDir } from '../fixtures/texts';

/** The Opus encoder this FFmpeg has, as arguments, or null. */
function opusEncoder(): string[] | null {
  if (!ffmpeg) return null;
  const listed = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], {
    encoding: 'utf8',
  }).stdout;
  if (/\blibopus\b/.test(listed)) return ['-c:a', 'libopus'];
  // FFmpeg's own, which wants stereo and to be told it is experimental.
  if (/^\s*A\S*\s+opus\b/m.test(listed)) {
    return ['-c:a', 'opus', '-strict', '-2', '-ac', '2'];
  }
  return null;
}

const opus = opusEncoder();
const skip = noFfmpeg ?? (opus ? false : 'this FFmpeg can’t make Opus');

/** A take as the recorder writes it: three seconds of stereo noise (a
 *  tone is too easy for an encoder to show its bitrate), WebM/Opus at
 *  256 kbps, written live (no length, no index). */
function takeBytes(): Uint8Array {
  const file = path.join(freshDir('take'), 'take.webm');
  const made = spawnSync(ffmpeg!, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'anoisesrc=duration=3:colour=pink:sample_rate=48000:amplitude=0.5',
    '-ac',
    '2',
    ...opus!,
    '-b:a',
    '256k',
    '-live',
    '1',
    file,
  ]);
  assert.equal(made.status, 0, String(made.stderr));
  return readFileSync(file);
}

/** Sends `bytes` as the page does: a piece at a time, then finishes it. */
function record(recordings: Recordings, bytes: Uint8Array, when: Date) {
  const id = recordings.begin(localOwner(1), 'audio/webm;codecs=opus', when);
  const piece = Math.ceil(bytes.byteLength / 4);
  for (let at = 0; at < bytes.byteLength; at += piece) {
    recordings.append(localOwner(1), id, bytes.subarray(at, at + piece));
  }
  return recordings.finish(localOwner(1), id);
}

/** Runs Record Audio on `file` and waits for it to end. */
async function save(file: string, values: Record<string, unknown>) {
  const out = freshDir('saved');
  const tools = new ToolQueue({
    handlers: new Map([['record-audio', handler as unknown as ToolHandler]]),
    getFfmpeg: (): ResolvedFfmpeg => ({
      dir: path.dirname(ffmpeg!),
      ffmpeg: ffmpeg!,
      ffprobe: ffprobe!,
      variant: 'lgpl',
      version: null,
    }),
    getOutputDir: () => out,
    engineOffers: ffmpegEngines,
  });
  const [job] = tools.run('record-audio', { files: [file], links: [], values });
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
  return { job: ended, outputs: tools.outputsOf(job.id) };
}

/** The bitrate FFprobe gives a file, in kbps. */
function kbpsOf(file: string) {
  const found = spawnSync(
    ffprobe!,
    [
      '-v',
      'error',
      '-show_entries',
      'format=bit_rate',
      '-of',
      'default=nw=1:nk=1',
      file,
    ],
    { encoding: 'utf8' },
  );
  return Number(found.stdout.trim()) / 1000;
}

describe('Record Audio: saving', { skip }, () => {
  const when = new Date(2026, 10, 20, 10, 42, 7);
  // Made once: every test saves the same take.
  let bytes: Uint8Array;
  const take = () => {
    bytes ??= takeBytes();
    const recordings = new Recordings(freshDir('recordings'));
    return record(recordings, bytes, when);
  };

  test('the take on disk is the whole of what was sent', () => {
    const saved = take();
    assert.ok(Buffer.from(bytes).equals(readFileSync(saved.path)));
    assert.equal(saved.size, bytes.byteLength);
    const facts = probe(saved.path);
    assert.equal(facts.audio?.codec, 'opus');
  });

  test('M4A and MP3 at each quality, smaller as it goes down', async () => {
    const saved = take();
    for (const [format, codec] of [
      ['M4A', 'aac'],
      ['MP3', 'mp3'],
    ] as const) {
      const sizes: number[] = [];
      for (const quality of ['High', 'Medium', 'Low']) {
        const { job, outputs } = await save(saved.path, { format, quality });
        assert.equal(
          job.status,
          'done',
          `${format} ${quality}: ${job.error ?? ''}`,
        );
        assert.equal(outputs.length, 1);
        const [out] = outputs;
        const ext = format.toLowerCase();
        // Named as the recording is.
        assert.equal(
          path.basename(out),
          `Recording 2026-11-20 at 10.42.07.${ext}`,
        );
        const facts = probe(out);
        assert.equal(facts.audio?.codec, codec);
        assert.ok(Math.abs(facts.seconds - 3) < 0.2, `${facts.seconds} s`);
        // At about the Quality's bitrate (encoders keep near, not exactly).
        const kbps = kbpsOf(out);
        const wanted = qualityKbps[quality];
        assert.ok(
          kbps > wanted * 0.6 && kbps < wanted * 1.3,
          `${format} ${quality}: ${kbps} kbps for ${wanted}`,
        );
        sizes.push(statSync(out).size);
      }
      assert.ok(sizes[0] > sizes[1] && sizes[1] > sizes[2], String(sizes));
    }
  });

  test('WAV, whatever the quality says', async () => {
    const saved = take();
    const { job, outputs } = await save(saved.path, {
      format: 'WAV',
      quality: 'Low',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(
      path.basename(outputs[0]),
      'Recording 2026-11-20 at 10.42.07.wav',
    );
    const facts = probe(outputs[0]);
    assert.equal(facts.audio?.codec, 'pcm_s16le');
    assert.equal(facts.audio?.sampleRate, 48_000);
    assert.ok(Math.abs(facts.seconds - 3) < 0.2, `${facts.seconds} s`);
  });

  test('a take cut off by a crash still saves', async () => {
    const saved = take();
    // A crash can stop the writing anywhere, even in the middle of a piece.
    truncateSync(saved.path, Math.floor(bytes.byteLength * 0.7));
    const { job, outputs } = await save(saved.path, { format: 'M4A' });
    assert.equal(job.status, 'done', job.error ?? '');
    const facts = probe(outputs[0]);
    assert.ok(facts.seconds > 1 && facts.seconds < 3, `${facts.seconds} s`);
  });

  test('a file with no sound is refused in words', async () => {
    const file = path.join(freshDir('picture'), 'Recording.webm');
    const made = spawnSync(ffmpeg!, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'color=black:size=64x64:duration=1',
      '-c:v',
      'libvpx',
      file,
    ]);
    if (made.status !== 0) return; // No VP8 encoder here: nothing to try.
    const { job, outputs } = await save(file, { format: 'WAV' });
    assert.equal(job.status, 'failed');
    assert.equal(job.error, 'The recording has no sound in it.');
    assert.deepEqual(outputs, []);
  });
});

describe('Record Audio: options', () => {
  test('every Quality has a bitrate, and High is what the page records', () => {
    for (const quality of options.quality.options) {
      assert.ok(qualityKbps[quality] > 0, quality);
    }
    assert.equal(recordingKbps('High'), 256);
    assert.ok(recordingKbps('High') > recordingKbps('Medium'));
    assert.ok(recordingKbps('Medium') > recordingKbps('Low'));
    // Something not listed (an older setting) is saved at High's.
    assert.equal(recordingKbps('Best'), 256);
  });

  test('Quality is asked only where it means something', () => {
    assert.deepEqual(options.format.options, ['M4A', 'MP3', 'WAV']);
    const asked = options.format.options.filter((format) =>
      isShown(options, 'quality', { format }),
    );
    assert.deepEqual(asked, ['M4A', 'MP3']);
  });
});
