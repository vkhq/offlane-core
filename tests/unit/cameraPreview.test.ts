// SPDX-License-Identifier: GPL-3.0-or-later
// Convert Images' Camera's Preview: the camera's JPEG saved with its
// picture data as it was and the RAW file's details added; a small one
// said; none, or one that isn't what it says, made the usual way instead;
// other formats converted from it; and macOS's "can't open" turned into
// the way to get the camera's picture where the reader finds one.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import { summarizeOptions, defaultValues } from '../../shared/tools';
import type { run } from '../../src/engine/runner';
import { RawReader } from '../../src/engines/libraw';
import {
  CHOOSE_PREVIEW,
  NO_PREVIEW_NOTE,
  UNREAD_PREVIEW_NOTE,
  cameraPreview,
  smallPreviewNote,
  withPreviewOffer,
} from '../../src/images/raw/cameraPreview';
import { RAW_UNREADABLE } from '../../src/images/os-image';
import {
  exifFromFacts,
  jpegWithExif,
  pictureDataStart,
} from '../../src/images/raw/previewJpeg';
import type { RawFacts } from '../../src/images/raw/types';
import type { HandlerContext } from '../../src/tools/queue';
import handler from '../../tools/images/convert-images/handler';
import manifest from '../../tools/images/convert-images/manifest';
import { FROM_RAW, options } from '../../tools/images/convert-images/options';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'camera-preview-')));
after(() => rmSync(root, { recursive: true, force: true }));

const facts: RawFacts = {
  make: 'Canon',
  model: 'Canon EOS R5',
  lens: 'RF24-105mm F4 L IS USM',
  iso: 400,
  shutter: 0.004,
  aperture: 4,
  focalLength: 50,
  takenAt: '2026-12-12T09:30:05',
  gps: { lat: 51.5, lon: -0.125, alt: 12 },
  width: 64,
  height: 48,
  orientation: 6,
  previews: [{ width: 64, height: 48, format: 'jpeg', bytes: 0 }],
  decodable: true,
  decoder: 'crx_load_raw',
};

/** A JPEG of `width` × `height` with EXIF of its own saying `orientation`. */
const jpegOf = (width: number, height: number, orientation = 1) =>
  sharp({
    create: { width, height, channels: 3, background: '#3a7' },
  })
    .jpeg()
    .withMetadata({ orientation })
    .toBuffer()
    .then((buffer) => new Uint8Array(buffer));

/** The start of a CR3, padded out: what the detector knows one by. */
function cr3(): Uint8Array {
  const file = new Uint8Array(8192);
  const head = [0, 0, 0, 24, ...'ftypcrx '].map((c) =>
    typeof c === 'string' ? c.charCodeAt(0) : c,
  );
  file.set(head);
  file.set([0, 0, 0, 1, ...[...'crx isom'].map((c) => c.charCodeAt(0))], 16);
  return file;
}

describe('the camera’s JPEG, with the RAW file’s details', () => {
  test('its picture data is kept byte for byte, with the details and orientation said', async () => {
    const jpeg = await jpegOf(64, 48, 3);
    const out = jpegWithExif(jpeg, exifFromFacts(facts, 6), {
      width: 64,
      height: 48,
    });
    assert.ok(out);
    assert.deepEqual(
      out.subarray(pictureDataStart(out)),
      jpeg.subarray(pictureDataStart(jpeg)),
    );
    const meta = await sharp(out).metadata();
    // Ours, not the one the preview carried.
    assert.equal(meta.orientation, 6);
    assert.equal(meta.width, 64);
    const exif = Buffer.from(meta.exif!).toString('latin1');
    for (const said of [
      'Canon EOS R5',
      'RF24-105mm F4 L IS USM',
      '2026:12:12 09:30:05',
    ]) {
      assert.ok(exif.includes(said), said);
    }
    // Only one EXIF segment.
    const app1 = [...out].filter(
      (byte, at) => byte === 0xff && out[at + 1] === 0xe1,
    ).length;
    assert.equal(app1, 1);
  });

  test('text that isn’t plain ASCII is left out rather than changed', async () => {
    const jpeg = await jpegOf(16, 16);
    const out = jpegWithExif(
      jpeg,
      exifFromFacts({ ...facts, model: 'Café‮', lens: null, gps: null }, 1),
      { width: 16, height: 16 },
    )!;
    const exif = Buffer.from((await sharp(out).metadata()).exif!).toString(
      'latin1',
    );
    assert.ok(exif.includes('Canon'));
    assert.ok(!exif.includes('Caf'));
  });

  test('a JPEG that isn’t the size said, isn’t whole, or isn’t a JPEG is refused', async () => {
    const jpeg = await jpegOf(32, 24);
    const exif = exifFromFacts(facts, 1);
    assert.equal(jpegWithExif(jpeg, exif, { width: 24, height: 32 }), null);
    assert.equal(
      jpegWithExif(jpeg.subarray(0, 40), exif, { width: 32, height: 24 }),
      null,
    );
    assert.equal(
      jpegWithExif(new Uint8Array(400), exif, { width: 32, height: 24 }),
      null,
    );
    // A segment that says it is longer than the file.
    const lying = Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 1, 2]);
    assert.equal(jpegWithExif(lying, exif, { width: 1, height: 1 }), null);
    // Endless padding and empty segments end, refused.
    const endless = new Uint8Array(100_000).fill(0xff);
    endless[1] = 0xd8;
    assert.equal(jpegWithExif(endless, exif, { width: 1, height: 1 }), null);
  });

  test('a small preview is said the way up it is shown', () => {
    assert.equal(
      smallPreviewNote({ width: 852, height: 640, orientation: 6, bytes: 1 }),
      'The camera saved only a small preview: 640 × 852.',
    );
    assert.equal(
      smallPreviewNote({ width: 8192, height: 5464, orientation: 1, bytes: 1 }),
      null,
    );
  });
});

type Answer = { code: number; stdout?: string; write?: Uint8Array };

/** A reader whose program answers as `answer` says, writing what it says
 *  to the output path a preview names. */
function fakeReader(answer: (args: string[]) => Answer | Promise<Answer>) {
  const calls: string[][] = [];
  const fake = (async (_file, args, opts) => {
    calls.push(args);
    const said = await answer(args);
    if (said.write) writeFileSync(args[2], said.write, { flag: 'wx' });
    if (said.stdout) opts?.onStdout?.(said.stdout);
    return {
      code: said.code,
      killed: opts?.signal?.aborted ?? false,
      timedOut: false,
      stderrTail: [],
    };
  }) as typeof run;
  return {
    reader: new RawReader({ program: () => '/fake/offlane-raw', run: fake }),
    calls,
  };
}

let jobs = 0;
/** A save folder with a CR3 in it, and a job's context for it. */
function job(name = 'IMG_0001.CR3') {
  const dir = path.join(root, `job-${jobs++}`);
  mkdirSync(dir);
  const input = path.join(dir, name);
  writeFileSync(input, cr3());
  const notes: string[] = [];
  const controller = new AbortController();
  const context = {
    input,
    signal: controller.signal,
    values: {},
    note: (text: string) => notes.push(text),
    progress: () => {},
    outputPath: (suffix: string, ext: string) =>
      path.join(dir, `IMG_0001${suffix}.${ext}`),
  } as unknown as HandlerContext<unknown>;
  return { dir, input, context, notes, cancel: () => controller.abort() };
}

const identifyWith = (jpeg: Uint8Array, more: Partial<RawFacts> = {}) =>
  JSON.stringify({
    ...facts,
    previews: [{ width: 64, height: 48, format: 'jpeg', bytes: jpeg.length }],
    ...more,
  });

describe('saving the camera’s preview', () => {
  test('to JPEG: the preview as it was, with details, read from a copy of the file', async () => {
    const jpeg = await jpegOf(64, 48);
    const { dir, input, context, notes } = job();
    const { reader, calls } = fakeReader((args) =>
      args[0] === 'identify'
        ? { code: 0, stdout: identifyWith(jpeg) }
        : {
            code: 0,
            write: jpeg,
            stdout: JSON.stringify({
              width: 64,
              height: 48,
              orientation: 6,
              bytes: jpeg.length,
            }),
          },
    );
    await cameraPreview(context, 'jpeg', { reader });
    const saved = path.join(dir, 'IMG_0001.jpg');
    const out = readFileSync(saved);
    assert.deepEqual(
      out.subarray(pictureDataStart(out)),
      Buffer.from(jpeg.subarray(pictureDataStart(jpeg))),
    );
    assert.equal((await sharp(out).metadata()).orientation, 6);
    // Never the person's file itself: a copy in the job's own folder.
    for (const args of calls) {
      assert.notEqual(args[1], input);
      assert.equal(path.dirname(path.dirname(args[1])), dir);
    }
    assert.deepEqual(notes, [
      'The camera saved only a small preview: 48 × 64.',
    ]);
    assert.deepEqual(readdirSync(dir).sort(), ['IMG_0001.CR3', 'IMG_0001.jpg']);
  });

  test('to another format: converted from the preview', async () => {
    const jpeg = await jpegOf(64, 48);
    const { dir, context } = job();
    const { reader } = fakeReader((args) =>
      args[0] === 'identify'
        ? { code: 0, stdout: identifyWith(jpeg) }
        : {
            code: 0,
            write: jpeg,
            stdout: JSON.stringify({
              width: 64,
              height: 48,
              orientation: 1,
              bytes: jpeg.length,
            }),
          },
    );
    let from = '';
    await cameraPreview(context, 'png', {
      reader,
      convert: async (input, own, format) => {
        from = input;
        assert.equal(format, 'png');
        const file = path.join(own, 'made.png');
        await sharp(input).png().toFile(file);
        return { file, ext: 'png' };
      },
    });
    assert.equal(path.basename(from), 'picture.jpg');
    const meta = await sharp(path.join(dir, 'IMG_0001.png')).metadata();
    assert.equal(meta.format, 'png');
    assert.deepEqual(readdirSync(dir).sort(), ['IMG_0001.CR3', 'IMG_0001.png']);
  });

  for (const [why, answer, said] of [
    [
      'no JPEG listed',
      (jpeg: Uint8Array) => (args: string[]) =>
        args[0] === 'identify'
          ? {
              code: 0,
              stdout: identifyWith(jpeg, {
                previews: [
                  { width: 64, height: 48, format: 'other', bytes: 10 },
                ],
              }),
            }
          : { code: 1 },
      NO_PREVIEW_NOTE,
    ],
    [
      'the program finding none',
      (jpeg: Uint8Array) => (args: string[]) =>
        args[0] === 'identify'
          ? { code: 0, stdout: identifyWith(jpeg) }
          : { code: 6 },
      NO_PREVIEW_NOTE,
    ],
    [
      'a camera LibRaw can’t read yet',
      () => () => ({ code: 2 }),
      UNREAD_PREVIEW_NOTE,
    ],
    [
      'a preview that isn’t the size it said',
      (jpeg: Uint8Array) => (args: string[]) =>
        args[0] === 'identify'
          ? { code: 0, stdout: identifyWith(jpeg) }
          : {
              code: 0,
              write: jpeg,
              stdout: JSON.stringify({
                width: 640,
                height: 480,
                orientation: 1,
                bytes: jpeg.length,
              }),
            },
      UNREAD_PREVIEW_NOTE,
    ],
  ] as const) {
    test(`with ${why}, the full picture is made, and said`, async () => {
      const jpeg = await jpegOf(64, 48);
      const { dir, context, notes } = job();
      const { reader } = fakeReader(answer(jpeg));
      let full = 0;
      await cameraPreview(context, 'jpeg', {
        reader,
        full: async (inner) => {
          full++;
          inner.note('From macOS.');
        },
      });
      assert.equal(full, 1);
      assert.deepEqual(notes, [`${said} From macOS.`]);
      assert.deepEqual(readdirSync(dir), ['IMG_0001.CR3']);
    });
  }

  test('a file that isn’t RAW by the time it is copied is refused', async () => {
    const { dir, input, context } = job();
    writeFileSync(input, await jpegOf(8, 8));
    const { reader, calls } = fakeReader(() => ({ code: 0 }));
    await assert.rejects(cameraPreview(context, 'jpeg', { reader }), {
      message: 'The file changed while it was being read.',
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(readdirSync(dir), ['IMG_0001.CR3']);
  });

  test('cancelled while the reader runs, nothing is left', async () => {
    const jpeg = await jpegOf(64, 48);
    const { dir, context, cancel } = job();
    const { reader } = fakeReader((args) => {
      cancel();
      return args[0] === 'identify'
        ? { code: 5 }
        : { code: 0, stdout: identifyWith(jpeg) };
    });
    let full = 0;
    await assert.rejects(
      cameraPreview(context, 'jpeg', {
        reader,
        full: async () => {
          full++;
        },
      }),
      { message: 'Cancelled' },
    );
    assert.equal(full, 0);
    assert.deepEqual(readdirSync(dir), ['IMG_0001.CR3']);
  });

  test('two at once, of the same file, each get their own', async () => {
    const jpeg = await jpegOf(64, 48);
    const { dir, input, context } = job();
    let n = 0;
    const second = {
      ...context,
      outputPath: (suffix: string, ext: string) =>
        path.join(dir, `IMG_0001${suffix} (2).${ext}`),
    } as HandlerContext<unknown>;
    const { reader } = fakeReader(async (args) => {
      await new Promise((resolve) => setTimeout(resolve, 5 * (n++ % 2)));
      return args[0] === 'identify'
        ? { code: 0, stdout: identifyWith(jpeg) }
        : {
            code: 0,
            write: jpeg,
            stdout: JSON.stringify({
              width: 64,
              height: 48,
              orientation: 1,
              bytes: jpeg.length,
            }),
          };
    });
    await Promise.all([
      cameraPreview(context, 'jpeg', { reader }),
      cameraPreview(second, 'jpeg', { reader }),
    ]);
    assert.ok(existsSync(input));
    assert.deepEqual(readdirSync(dir).sort(), [
      'IMG_0001 (2).jpg',
      'IMG_0001.CR3',
      'IMG_0001.jpg',
    ]);
  });
});

describe('when macOS can’t open the camera’s files', () => {
  const unreadable = new Error(RAW_UNREADABLE);

  test('the camera’s preview is offered where the reader finds one', async () => {
    const jpeg = await jpegOf(8, 8);
    const { context } = job();
    const { reader } = fakeReader(() => ({
      code: 0,
      stdout: identifyWith(jpeg),
    }));
    const said = (await withPreviewOffer(context, unreadable, reader)) as Error;
    assert.equal(said.message, CHOOSE_PREVIEW);
    assert.equal(
      CHOOSE_PREVIEW,
      'macOS can’t open this camera’s RAW files yet. Choose Camera’s Preview to get the picture the camera saved.',
    );
  });

  test('as it was, without the reader, without a JPEG in the file, or for another error', async () => {
    const jpeg = await jpegOf(8, 8);
    const { context } = job();
    assert.equal(await withPreviewOffer(context, unreadable, null), unreadable);
    const none = fakeReader(() => ({
      code: 0,
      stdout: identifyWith(jpeg, { previews: [] }),
    }));
    assert.equal(
      await withPreviewOffer(context, unreadable, none.reader),
      unreadable,
    );
    const broken = fakeReader(() => ({ code: 3 }));
    assert.equal(
      await withPreviewOffer(context, unreadable, broken.reader),
      unreadable,
    );
    const other = new Error('Something else.');
    const good = fakeReader(() => ({ code: 0, stdout: identifyWith(jpeg) }));
    assert.equal(await withPreviewOffer(context, other, good.reader), other);
    assert.deepEqual(good.calls, []);
  });
});

describe('the choice in Convert Images', () => {
  test('shown only with RAW files, the usual way first and unsaid', () => {
    assert.equal(options.fromRaw.rawOnly, true);
    assert.equal(options.fromRaw.value, FROM_RAW[0]);
    const values = defaultValues(options);
    assert.deepEqual(summarizeOptions(options, values), ['JPEG']);
    assert.deepEqual(
      summarizeOptions(options, { ...values, fromRaw: FROM_RAW[1] }),
      ['JPEG', 'Camera’s Preview'],
    );
  });

  test('the reader is needed only for the preview, and only of a RAW file', () => {
    const values = { format: 'JPEG', fromRaw: FROM_RAW[1] };
    assert.deepEqual(handler.programs!(values, ['/a/IMG_1.CR3', '/a/b.jpg']), [
      { toolkit: 'media', name: 'offlane-raw' },
    ]);
    assert.deepEqual(handler.programs!(values, ['/a/b.jpg']), []);
    assert.deepEqual(
      handler.programs!({ ...values, fromRaw: FROM_RAW[0] }, ['/a/IMG_1.CR3']),
      [],
    );
  });

  test('found by what photographers call it', () => {
    for (const word of ['cull', 'preview', 'embedded jpeg', 'raw to jpg']) {
      assert.ok(manifest.keywords?.includes(word), word);
    }
  });
});
