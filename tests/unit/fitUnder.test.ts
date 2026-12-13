// SPDX-License-Identifier: GPL-3.0-or-later
// Fit Under on real files: Compress Video through the tool queue with
// FFmpeg, and Compress Images through the image work itself. What is made
// must really be under the size; a file already under it is left alone;
// one that can't get there makes nothing; and the temporary folder goes
// however the run ends. The video tests skip, saying why, where there is
// no FFmpeg.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import type { ResolvedFfmpeg } from '../../src/engine/binaries';
import { fitImage, MADE_SMALLER } from '../../src/images/fit';
import type { ImageRunner } from '../../src/images/pool';
import type { OsImage } from '../../src/images/os-image';
import { processImage } from '../../src/images/work';
import { workFolderPrefix } from '../../src/tools/output';
import {
  type HandlerContext,
  type ToolHandler,
  ToolQueue,
} from '../../src/tools/queue';
import type { ToolJob } from '../../shared/tools';
import handler from '../../tools/video/compress-video/handler';
import { ffmpegEngines } from '../fixtures/engines';
import { ffmpeg, ffprobe, noFfmpeg, probe } from '../fixtures/media';
import { freshDir } from '../fixtures/texts';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fit-under-')));
after(() => rmSync(root, { recursive: true, force: true }));

/** A hard video to make small: a moving pattern under noise, `seconds`
 *  long, `width` × `height`, at a high bit rate, with a tone unless
 *  `audio` is false. */
function noisyVideo(
  width: number,
  height: number,
  { seconds = 6, audio = true } = {},
): string {
  const out = path.join(freshDir('noisy'), 'noisy.mp4');
  const made = spawnSync(ffmpeg!, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=duration=${seconds}:size=${width}x${height}:rate=25,noise=alls=30:allf=t`,
    ...(audio
      ? [
          '-f',
          'lavfi',
          '-i',
          `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
        ]
      : []),
    '-c:v',
    'mpeg4',
    '-q:v',
    '3',
    ...(audio ? ['-c:a', 'aac', '-b:a', '128k'] : []),
    '-shortest',
    out,
  ]);
  assert.equal(made.status, 0, String(made.stderr));
  return out;
}

/** Runs Compress Video on `file`, saving in a folder of its own. With
 *  `cancelAfter`, the job is cancelled that many ms after it starts. */
async function compress(
  file: string,
  values: Record<string, unknown>,
  cancelAfter?: number,
) {
  const out = freshDir('saved');
  const tools = new ToolQueue({
    handlers: new Map([['compress-video', handler as unknown as ToolHandler]]),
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
  const [job] = tools.run('compress-video', {
    files: [file],
    links: [],
    values,
  });
  if (cancelAfter !== undefined) {
    setTimeout(() => tools.cancel(job.id), cancelAfter);
  }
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

/** What is left in the save folder: never a work folder. */
const leftIn = (folder: string) =>
  readdirSync(folder).filter((name) => name.startsWith(workFolderPrefix));

describe('Fit Under: Compress Video', { skip: noFfmpeg ?? false }, () => {
  test('a wide video under 1 MB: smaller picture, really under', async () => {
    const input = noisyVideo(1280, 720);
    assert.ok(statSync(input).size > 1_000_000, 'the clip is big enough');
    const { job, outputs, out } = await compress(input, {
      fit: 'Other Size',
      size: '1 MB',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(outputs.length, 1);
    assert.ok(statSync(outputs[0]).size <= 1_000_000);
    const facts = probe(outputs[0]);
    assert.equal(facts.video?.codec, 'h264');
    assert.equal(facts.audio?.codec, 'aac');
    // Too few bits for 720p at 25 frames: a step smaller, its shape kept.
    assert.deepEqual([facts.video?.width, facts.video?.height], [960, 540]);
    assert.match(job.note ?? '', /made 960 × 540 to fit/);
    assert.ok(Math.abs(facts.seconds - 6) < 0.3, `${facts.seconds} s`);
    assert.deepEqual(leftIn(out), []);
  });

  test('a vertical, silent one keeps its shape and is under', async () => {
    const input = noisyVideo(720, 1280, { audio: false });
    const { job, outputs } = await compress(input, {
      fit: 'Other Size',
      size: '1 MB',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.ok(statSync(outputs[0]).size <= 1_000_000);
    const facts = probe(outputs[0]);
    assert.equal(facts.audio, null);
    assert.ok(facts.video!.height > facts.video!.width);
  });

  test('a video already under the size is left alone', async () => {
    const input = noisyVideo(320, 240, { seconds: 1 });
    const { job, outputs } = await compress(input, { fit: '8 MB' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(outputs, []);
    assert.equal(job.note, 'Already under 8 MB, so it was left as it is.');
  });

  test('a size it can’t sensibly meet makes nothing, and says why', async () => {
    const input = noisyVideo(1280, 720);
    const { job, outputs, out } = await compress(input, {
      fit: 'Other Size',
      size: '20 KB',
    });
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /can’t fit it under 20 KB/);
    assert.match(job.error ?? '', /The smallest it could be is about/);
    assert.deepEqual(outputs, []);
    assert.deepEqual(readdirSync(out), []);
  });

  test('a typed size it can’t read is refused before any work', async () => {
    const input = noisyVideo(320, 240, { seconds: 1 });
    const { job, outputs } = await compress(input, {
      fit: 'Other Size',
      size: 'small',
    });
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /Type a size such as/);
    assert.deepEqual(outputs, []);
  });

  test('cancelled half-way: nothing saved, nothing left behind', async () => {
    const input = noisyVideo(1280, 720, { seconds: 20 });
    const { job, outputs, out } = await compress(
      input,
      { fit: 'Other Size', size: '2 MB' },
      400,
    );
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(outputs, []);
    assert.deepEqual(readdirSync(out), []);
  });

  test('without a size it compresses as before', async () => {
    const input = noisyVideo(320, 240, { seconds: 1 });
    const { job, outputs } = await compress(input, { quality: 40 });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(outputs.length, 1);
    assert.equal(probe(outputs[0]).video?.codec, 'h264');
  });
});

/** The image work as the worker runs it, with no Mac encoder. */
const os: OsImage = {
  available: () => false,
  decode: async () => {
    throw new Error('No Mac here.');
  },
  decodeRaw: async () => {
    throw new Error('No Mac here.');
  },
  encodeHeic: async () => {
    throw new Error('No Mac here.');
  },
};

/** Runs jobs as the worker would, counting them. */
function localRunner() {
  const jobs: unknown[] = [];
  const runner: ImageRunner = {
    run: (job, { signal, onProgress }) => {
      jobs.push(job.op);
      return processImage(job, { os, signal, progress: onProgress });
    },
  };
  return { runner, jobs };
}

/** What fitImage is given: the queue's naming, in a folder of its own. */
function contextFor(input: string) {
  const out = mkdtempSync(path.join(root, 'out-'));
  const notes: string[] = [];
  const progress: number[] = [];
  const controller = new AbortController();
  const context = {
    input,
    inputs: [input],
    values: {},
    signal: controller.signal,
    progress: (percent: number | null) => {
      if (percent !== null) progress.push(percent);
    },
    note: (text: string) => void notes.push(text),
    outputPath: (suffix: string, ext: string) =>
      path.join(out, `${path.parse(input).name}${suffix}.${ext}`),
    unusedPath: () => {},
    ffmpeg: () => {
      throw new Error('No FFmpeg here.');
    },
    run: async () => {
      throw new Error('Nothing to run.');
    },
  } as unknown as HandlerContext<unknown>;
  return { context, out, notes, progress, controller };
}

/** A noisy photo: hard to make small, as a real one is. */
async function noisyPhoto(width: number, height: number): Promise<string> {
  const pixels = Buffer.alloc(width * height * 3);
  let seed = 7;
  for (let at = 0; at < pixels.length; at++) {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    pixels[at] = (seed >> 16) & 0xff;
  }
  const file = path.join(mkdtempSync(path.join(root, 'photo-')), 'photo.jpg');
  writeFileSync(
    file,
    await sharp(pixels, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 95 })
      .toBuffer(),
  );
  return file;
}

describe('Fit Under: Compress Images', () => {
  test('quality first, then smaller, until really under', async () => {
    const input = await noisyPhoto(1600, 1200);
    const before = statSync(input).size;
    const target = Math.round(before / 6);
    const { context, out, notes, progress } = contextFor(input);
    const { runner, jobs } = localRunner();
    await fitImage(context, target, runner);
    const made = readdirSync(out);
    assert.deepEqual(made, ['photo-compressed.jpg']);
    const saved = path.join(out, made[0]);
    assert.ok(statSync(saved).size <= target);
    // It had to be made smaller: quality alone can't take off five sixths
    // of noise.
    const meta = await sharp(saved).metadata();
    assert.ok(meta.width! < 1600, String(meta.width));
    // Its shape kept, to the pixel.
    assert.ok(Math.abs((meta.width! * 3) / 4 - meta.height!) <= 1);
    assert.ok(notes.includes(MADE_SMALLER), notes.join(' | '));
    assert.ok(jobs.length > 1);
    // The bar never goes back.
    assert.deepEqual(
      progress,
      [...progress].sort((a, b) => a - b),
    );
    // The original is as it was.
    assert.equal(statSync(input).size, before);
  });

  test('a little over: only the quality is lowered', async () => {
    const input = await noisyPhoto(800, 600);
    const target = Math.round(statSync(input).size * 0.8);
    const { context, out, notes } = contextFor(input);
    const { runner, jobs } = localRunner();
    await fitImage(context, target, runner);
    const [made] = readdirSync(out);
    const meta = await sharp(path.join(out, made)).metadata();
    assert.equal(meta.width, 800);
    assert.ok(statSync(path.join(out, made)).size <= target);
    assert.ok(!notes.includes(MADE_SMALLER));
    assert.ok(jobs.every((op) => !('scale' in (op as object))));
  });

  test('already under: left alone, no work at all', async () => {
    const input = await noisyPhoto(100, 100);
    const { context, out, notes } = contextFor(input);
    const { runner, jobs } = localRunner();
    await fitImage(context, 25_000_000, runner);
    assert.deepEqual(readdirSync(out), []);
    assert.deepEqual(jobs, []);
    assert.deepEqual(notes, ['Already under 25 MB, so it was left as it is.']);
  });

  test('can’t get there: nothing made, the smallest said', async () => {
    const input = await noisyPhoto(1200, 900);
    const { context, out } = contextFor(input);
    const { runner } = localRunner();
    await assert.rejects(
      fitImage(context, 10_000, runner),
      /^Error: Offlane can’t fit it under 10 KB\. The smallest it could be is about \d+ KB\.$/,
    );
    assert.deepEqual(readdirSync(out), []);
  });

  test('cancelled: nothing made, nothing left behind', async () => {
    const input = await noisyPhoto(1200, 900);
    const { context, out, controller } = contextFor(input);
    const { runner } = localRunner();
    const cancelling: ImageRunner = {
      run: async (job, options) => {
        const result = await runner.run(job, options);
        controller.abort();
        return result;
      },
    };
    await assert.rejects(fitImage(context, 10_000, cancelling), /Cancelled/);
    assert.deepEqual(readdirSync(out), []);
  });

  test('a file gone is said plainly', async () => {
    const { context } = contextFor(path.join(root, 'gone.jpg'));
    await assert.rejects(
      fitImage(context, 1_000_000, localRunner().runner),
      /^Error: Can’t read this file\. It may have been moved\.$/,
    );
  });
});
