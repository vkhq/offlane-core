// SPDX-License-Identifier: GPL-3.0-or-later
// A RAW file macOS can't open, through the image work, with offlane-raw
// stood in for: macOS first, always; LibRaw only where macOS can't, with
// its tones matched to the camera's preview; the person told how to get
// LibRaw where it isn't there; the camera's preview where LibRaw can't
// render the file either; and every way it can go wrong (a hostile TIFF, a
// huge one, a cancel, a full disk) ending cleanly, with nothing left.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import type { RunOptions, RunResult } from '../../src/engine/runner';
import { listExif } from '../../src/images/exif';
import { checkToWorker } from '../../src/images/messages';
import { type OsImage, RAW_UNREADABLE } from '../../src/images/os-image';
import { ImageError, tooLarge } from '../../src/images/plan';
import { ImagePool, type WorkerHandle } from '../../src/images/pool';
import {
  RAW_INSTALL,
  RAW_UPDATE,
  type RawAccess,
} from '../../src/images/raw/access';
import {
  LIBRAW_MATCHED,
  LIBRAW_PREVIEW,
  LIBRAW_UNMATCHED,
} from '../../src/images/raw/render';
import { writeTiff16 } from '../../src/images/raw/tiff16';
import { type Picture, meanDeltaE, smallCopy } from '../../src/images/raw/tone';
import { type WorkDeps, plainError, processImage } from '../../src/images/work';
import { camera, grey, scene, toned } from '../fixtures/photo';
import { dngLike } from '../fixtures/tiff';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'raw-libraw-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const workDir = () => mkdtempSync(path.join(root, `job-${made++}-`));

/** The RAW file the jobs are given: a DNG-like TIFF. */
const input = path.join(root, 'photo.dng');
writeFileSync(input, dngLike());

/** The render LibRaw makes in these tests, and the camera's own look of it. */
const W = 480;
const H = 320;
const render = scene(W, H, 5);
const look = toned(render, camera);

/** `picture` as 16-bit RGB. */
const sixteen = (picture: Picture) =>
  Uint16Array.from(picture.data, (value) => Math.round(value * 65535));

/** `picture` as 8-bit RGB. */
const eight = (picture: Picture) =>
  Buffer.from(
    Uint8Array.from(picture.data, (value) => Math.round(value * 255)),
  );

/** Writes `picture` to `file` as offlane-raw's 16-bit TIFF. */
async function writeRender(file: string, picture: Picture) {
  const handle = await open(file, 'wx');
  try {
    const writer = writeTiff16(handle, picture.width, picture.height, null);
    await writer.write(sixteen(picture));
    await writer.finish();
  } finally {
    await handle.close();
  }
}

/** `picture` as a JPEG of the camera's. */
const jpegOf = (picture: Picture) =>
  sharp(eight(picture), {
    raw: { width: picture.width, height: picture.height, channels: 3 },
  })
    .jpeg({ quality: 95 })
    .toBuffer();

const facts = (more: Record<string, unknown> = {}) => ({
  make: 'Maker',
  model: 'New One',
  iso: 200,
  shutter: 0.004,
  aperture: 4,
  takenAt: '2026-12-01T10:20:30',
  width: W,
  height: H,
  orientation: 1,
  previews: [{ width: W, height: H, format: 'jpeg', bytes: 1000 }],
  decodable: true,
  ...more,
});

type Fake = {
  identify?: () => unknown;
  preview?: (
    out: string,
  ) => Promise<{ width: number; height: number; orientation?: number } | null>;
  render?: (out: string, options: RunOptions) => Promise<number>;
};

/** Stands in for offlane-raw: each command as `fake` says, recorded. */
function fakeReader(fake: Fake = {}) {
  const calls: string[] = [];
  const run = async (
    _program: string,
    args: string[],
    options: RunOptions = {},
  ): Promise<RunResult> => {
    calls.push(args[0]);
    const done = (code: number, answer?: unknown): RunResult => {
      if (answer !== undefined) options.onStdout?.(JSON.stringify(answer));
      return { code, killed: false, timedOut: false, stderrTail: [] };
    };
    switch (args[0]) {
      case 'identify':
        return done(0, (fake.identify ?? facts)());
      case 'preview': {
        const said = await (fake.preview ?? defaultPreview)(args[2]);
        if (!said) return done(6);
        const { size } = await open(args[2]).then(async (handle) => {
          const info = await handle.stat();
          await handle.close();
          return info;
        });
        return done(0, { orientation: 1, ...said, bytes: size });
      }
      case 'render': {
        const code = await (fake.render ?? defaultRender)(args[2], options);
        return done(code, code === 0 ? { width: W, height: H } : undefined);
      }
      default:
        return done(1);
    }
  };
  return { run: run as WorkDeps['run'], calls };
}

const defaultPreview = async (out: string) => {
  writeFileSync(out, await jpegOf(look));
  return { width: W, height: H };
};
const defaultRender = async (out: string) => {
  await writeRender(out, render);
  return 0;
};

/** macOS as the fake has it: opening the RAW file, or not. */
const macOs = (opens: boolean): OsImage => ({
  available: () => true,
  decode: () => Promise.reject(new Error('Not this.')),
  decodeRaw: async (_input, output) => {
    if (!opens) throw new ImageError(RAW_UNREADABLE);
    await writeRender(output, look);
  },
  encodeHeic: () => Promise.reject(new Error('Not this.')),
});

const LIBRAW: RawAccess = { program: '/Applications/Toolkits/offlane-raw' };

/** Converts the RAW file to a JPEG in a fresh folder, as Convert Images
 *  would. */
async function convert(
  deps: Partial<WorkDeps> & { os?: OsImage },
  op: 'convert' | 'resize' = 'convert',
) {
  const dir = workDir();
  const result = await processImage(
    {
      input,
      dir,
      op:
        op === 'convert'
          ? { kind: 'convert', format: 'jpeg' }
          : { kind: 'resize', width: 200 },
    },
    { os: macOs(false), ...deps },
  );
  return { ...result, dir };
}

/** A JPEG as a small copy, to compare colours by. */
async function smallOf(file: string): Promise<Picture> {
  const { data, info } = await sharp(file)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return smallCopy(
    {
      width: info.width,
      height: info.height,
      data: Float32Array.from(data, (value) => value / 255),
    },
    info.width / info.height,
  );
}

/** The files a job left in its folder, but the RAW file's own copy and the
 *  picture it made. */
const leftIn = (dir: string, but: string[] = []) =>
  readdirSync(dir).filter(
    (name) => !name.startsWith('source.') && !but.includes(name),
  );

describe('macOS first, always', () => {
  test('a file macOS opens never reaches LibRaw', async () => {
    const fake = fakeReader();
    const result = await convert({
      os: macOs(true),
      raw: LIBRAW,
      run: fake.run,
    });
    assert.deepEqual(fake.calls, []);
    assert.equal(result.note, undefined);
  });

  test('macOS stopping for any other reason isn’t passed to LibRaw', async () => {
    const fake = fakeReader();
    const os: OsImage = {
      ...macOs(true),
      decodeRaw: () =>
        Promise.reject(new ImageError('This image took too long to open.')),
    };
    await assert.rejects(convert({ os, raw: LIBRAW, run: fake.run }), {
      message: 'This image took too long to open.',
    });
    assert.deepEqual(fake.calls, []);
  });
});

describe('where LibRaw isn’t there', () => {
  test('the person is told to install the Media toolkit, or update it', async () => {
    await assert.rejects(convert({ raw: { offer: 'install' } }), {
      message: RAW_INSTALL,
    });
    await assert.rejects(convert({ raw: { offer: 'update' } }), {
      message: RAW_UPDATE,
    });
    assert.equal(
      RAW_INSTALL,
      'macOS can’t open this camera’s RAW files yet. The Media toolkit can: install it from Settings.',
    );
  });

  test('on a Mac with no build of it, macOS’s words stand alone', async () => {
    await assert.rejects(convert({ raw: null }), { message: RAW_UNREADABLE });
  });

  test('main says which, with every job, and the worker checks it', () => {
    const job = { input, dir: root, op: { kind: 'convert', format: 'jpeg' } };
    const check = (raw: unknown) =>
      checkToWorker({ type: 'run', id: 'a', job: { ...job, raw } });
    assert.deepEqual(check(LIBRAW)?.job.raw, LIBRAW);
    assert.deepEqual(check({ offer: 'update' })?.job.raw, { offer: 'update' });
    assert.equal(check(undefined)?.job.raw, null);
    for (const bad of [
      { program: 'offlane-raw' },
      { program: '/a/../b' },
      { offer: 'maybe' },
      { program: '/a', offer: 'install' },
      'offlane-raw',
    ]) {
      assert.equal(check(bad), null, JSON.stringify(bad));
    }
  });

  test('the pool says it as each job starts, over whatever the job said', async () => {
    const sent: unknown[] = [];
    let access: RawAccess = { offer: 'install' };
    const listeners: Record<string, (message: unknown) => void> = {};
    const worker: WorkerHandle = {
      postMessage: (message) => {
        sent.push(message);
        const { id } = message as { id: string };
        setImmediate(() =>
          listeners.message?.({
            type: 'done',
            id,
            result: { file: null, ext: 'jpg' },
          }),
        );
      },
      kill: () => true,
      on: ((event: string, listener: (message: unknown) => void) => {
        listeners[event] = listener;
      }) as WorkerHandle['on'],
    };
    const pool = new ImagePool({ fork: () => worker, raw: () => access });
    const job = {
      input,
      dir: root,
      op: { kind: 'convert' as const, format: 'jpeg' as const },
    };
    await pool.run(
      { ...job, raw: { program: '/tmp/not-ours' } },
      { signal: new AbortController().signal },
    );
    access = LIBRAW;
    await pool.run(job, { signal: new AbortController().signal });
    pool.stop();
    assert.deepEqual(
      sent.map((message) => (message as { job: { raw: unknown } }).job.raw),
      [{ offer: 'install' }, LIBRAW],
    );
  });
});

describe('LibRaw, where macOS can’t', () => {
  test('renders it, matched to the camera’s preview, with a note and its details', async () => {
    const fake = fakeReader();
    const result = await convert({ raw: LIBRAW, run: fake.run });
    assert.deepEqual(fake.calls, ['identify', 'preview', 'render']);
    assert.equal(result.note, LIBRAW_MATCHED);
    assert.ok(result.file);
    const meta = await sharp(result.file).metadata();
    assert.deepEqual([meta.width, meta.height], [W, H]);
    // The camera's details, as identify gave them, and upright.
    const listed = listExif(meta.exif!);
    assert.ok(listed?.ifd0.includes(0x010f));
    assert.ok(listed?.exif.includes(0x9003));
    assert.equal(meta.orientation ?? 1, 1);
    // Its colours are the camera's, not LibRaw's plain ones.
    const ours = await smallOf(result.file);
    const theirs = smallCopy(look, W / H);
    const plain = smallCopy(render, W / H);
    assert.ok(meanDeltaE(ours, theirs) < 2.5, `ΔE ${meanDeltaE(ours, theirs)}`);
    assert.ok(meanDeltaE(plain, theirs) > 5);
    // Only the picture it made is left, for the caller to take.
    assert.deepEqual(leftIn(result.dir, [path.basename(result.file)]), [
      'toned.tiff',
    ]);
  });

  test('every tool gets it: a resize, and Remove Background’s picture', async () => {
    const resized = await convert(
      { raw: LIBRAW, run: fakeReader().run },
      'resize',
    );
    // After what the tool says of the format it saved in.
    assert.ok(resized.note?.endsWith(LIBRAW_MATCHED), String(resized.note));
    const dir = workDir();
    const cutout = await processImage(
      { input, dir, op: { kind: 'cutout-source', longest: null } },
      { os: macOs(false), raw: LIBRAW, run: fakeReader().run },
    );
    assert.equal(cutout.note, LIBRAW_MATCHED);
  });

  test('with no preview to match, it is stretched gently, and says colours may differ', async () => {
    const fake = fakeReader({ identify: () => facts({ previews: [] }) });
    const result = await convert({ raw: LIBRAW, run: fake.run });
    assert.deepEqual(fake.calls, ['identify', 'render']);
    assert.equal(result.note, LIBRAW_UNMATCHED);
  });

  test('a preview of another picture isn’t matched to', async () => {
    const fake = fakeReader({
      preview: async (out) => {
        writeFileSync(out, await jpegOf(toned(scene(W, H, 77), camera)));
        return { width: W, height: H };
      },
    });
    assert.equal(
      (await convert({ raw: LIBRAW, run: fake.run })).note,
      LIBRAW_UNMATCHED,
    );
  });

  test('a black-and-white preview leaves the colours in', async () => {
    const fake = fakeReader({
      preview: async (out) => {
        writeFileSync(out, await jpegOf(grey(look)));
        return { width: W, height: H };
      },
    });
    const result = await convert({ raw: LIBRAW, run: fake.run });
    assert.equal(result.note, LIBRAW_MATCHED);
    const stats = await sharp(result.file!).stats();
    const [r, g, b] = stats.channels.map((channel) => channel.mean);
    assert.ok(Math.max(Math.abs(r - g), Math.abs(g - b)) > 5, 'not grey');
  });

  test('a sideways preview is matched once turned', async () => {
    const fake = fakeReader({
      preview: async (out) => {
        const turned = await sharp(await jpegOf(look))
          .rotate(90)
          .jpeg()
          .toBuffer();
        writeFileSync(out, turned);
        return { width: H, height: W, orientation: 8 };
      },
    });
    assert.equal(
      (await convert({ raw: LIBRAW, run: fake.run })).note,
      LIBRAW_MATCHED,
    );
  });

  test('it is toned at 16 bits a channel, and kept at 16 for the tools', async () => {
    const result = await convert({ raw: LIBRAW, run: fakeReader().run });
    const meta = await sharp(path.join(result.dir, 'toned.tiff')).metadata();
    assert.equal(meta.depth, 'ushort');
    assert.equal(meta.channels, 3);
    // Neighbouring tones of the render stay apart: more levels than eight
    // bits could hold in one channel.
    const { data } = await sharp(path.join(result.dir, 'toned.tiff'))
      .toColourspace('rgb16')
      .raw({ depth: 'ushort' })
      .toBuffer({ resolveWithObject: true });
    const levels = new Set(
      new Uint16Array(data.buffer, data.byteOffset, data.length / 2),
    );
    assert.ok(levels.size > 256, `${levels.size} levels`);
  });
});

describe('where LibRaw can’t render it either', () => {
  const big = { width: 1800, height: 1200 };
  const bigPreview = async (out: string) => {
    writeFileSync(out, await jpegOf(smallCopyAt(look, big.width, big.height)));
    return big;
  };

  test('a preview of 2 megapixels or more is used, with a note', async () => {
    const fake = fakeReader({
      identify: () =>
        facts({ previews: [{ ...big, format: 'jpeg', bytes: 1 }] }),
      preview: bigPreview,
      render: async () => 2,
    });
    const result = await convert({ raw: LIBRAW, run: fake.run });
    assert.equal(result.note, LIBRAW_PREVIEW);
    const meta = await sharp(result.file!).metadata();
    assert.deepEqual([meta.width, meta.height], [big.width, big.height]);
    assert.ok(listExif(meta.exif!)?.ifd0.includes(0x010f));
    assert.deepEqual(leftIn(result.dir, [path.basename(result.file!)]), []);
  });

  test('a smaller one isn’t: macOS’s words stand, for Convert Images to offer it', async () => {
    const fake = fakeReader({ render: async () => 2 });
    await assert.rejects(convert({ raw: LIBRAW, run: fake.run }), {
      message: RAW_UNREADABLE,
    });
  });
});

/** `picture` resized to `width` × `height`. */
function smallCopyAt(picture: Picture, width: number, height: number): Picture {
  const data = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from =
        (Math.floor((y * picture.height) / height) * picture.width +
          Math.floor((x * picture.width) / width)) *
        3;
      data.set(picture.data.subarray(from, from + 3), (y * width + x) * 3);
    }
  }
  return { width, height, data };
}

describe('ending cleanly', () => {
  test('a hostile TIFF from the program is refused, and nothing is left', async () => {
    const hostile: [string, (out: string) => Promise<void>][] = [
      ['not a TIFF', async (out) => writeFileSync(out, 'GIF89a nonsense')],
      ['empty', async (out) => writeFileSync(out, '')],
      [
        'cut short',
        async (out) => {
          await writeRender(out, render);
          const handle = await open(out, 'r+');
          await handle.truncate(5000);
          await handle.close();
        },
      ],
      [
        'its strips past its end',
        async (out) => {
          await writeRender(out, render);
          const handle = await open(out, 'r+');
          // The directory's first strip offset, made to point far away.
          const head = Buffer.alloc(8);
          await handle.read(head, 0, 8, 0);
          const ifd = head.readUInt32LE(4);
          const entry = Buffer.alloc(12 * 11);
          await handle.read(entry, 0, entry.length, ifd + 2);
          const stripsAt = entry.readUInt32LE(5 * 12 + 8);
          const far = Buffer.alloc(4);
          far.writeUInt32LE(0x7fffffff);
          await handle.write(far, 0, 4, stripsAt);
          await handle.close();
        },
      ],
      [
        'a link to elsewhere',
        async (out) => {
          const { symlinkSync } = await import('node:fs');
          symlinkSync(input, out);
        },
      ],
    ];
    for (const [what, write] of hostile) {
      const fake = fakeReader({
        render: async (out) => {
          await write(out);
          return 0;
        },
      });
      const dir = workDir();
      await assert.rejects(
        processImage(
          { input, dir, op: { kind: 'convert', format: 'jpeg' } },
          { os: macOs(false), raw: LIBRAW, run: fake.run },
        ),
        (error: unknown) =>
          error instanceof ImageError &&
          error.message === 'The camera RAW reader couldn’t read this file.',
        what,
      );
      assert.deepEqual(leftIn(dir), [], what);
    }
  });

  test('a render of another size than the program said is refused', async () => {
    const fake = fakeReader({
      render: async (out) => {
        await writeRender(out, scene(W, H - 1, 5));
        return 0;
      },
    });
    const dir = workDir();
    await assert.rejects(
      processImage(
        { input, dir, op: { kind: 'convert', format: 'jpeg' } },
        { os: macOs(false), raw: LIBRAW, run: fake.run },
      ),
      { message: 'The camera RAW reader couldn’t read this file.' },
    );
    assert.deepEqual(leftIn(dir), []);
  });

  test('the reader’s own words, where it stops: too long, or gone', async () => {
    const slow: WorkDeps['run'] = async () => ({
      code: null,
      killed: true,
      timedOut: true,
      stderrTail: [],
    });
    await assert.rejects(convert({ raw: LIBRAW, run: slow }), {
      message: 'The camera RAW reader took too long.',
    });
    const gone: WorkDeps['run'] = () => Promise.reject(new Error('ENOENT'));
    await assert.rejects(convert({ raw: LIBRAW, run: gone }), {
      message: 'The camera RAW reader couldn’t start.',
    });
  });

  test('a huge picture is refused before it is rendered', async () => {
    const fake = fakeReader({
      identify: () => facts({ width: 20000, height: 20000 }),
    });
    await assert.rejects(convert({ raw: LIBRAW, run: fake.run }), ImageError);
    assert.deepEqual(fake.calls, ['identify']);
    // And the program saying so.
    const refusing = fakeReader({ render: async () => 4 });
    await assert.rejects(convert({ raw: LIBRAW, run: refusing.run }), {
      message: tooLarge,
    });
  });

  test('a render larger than said is refused by its own size', async () => {
    const fake = fakeReader({
      render: async (out) => {
        // A TIFF whose header claims more pixels than any picture may have.
        const handle = await open(out, 'wx');
        const writer = writeTiff16(handle, 20000, 20000, null);
        await writer.write(new Uint16Array(20000 * 3));
        await handle.close();
        return 0;
      },
    });
    const dir = workDir();
    await assert.rejects(
      processImage(
        { input, dir, op: { kind: 'convert', format: 'jpeg' } },
        { os: macOs(false), raw: LIBRAW, run: fake.run },
      ),
      ImageError,
    );
    assert.deepEqual(leftIn(dir), []);
  });

  test('cancelled while it renders, or while it is toned: Cancelled, nothing left', async () => {
    const controller = new AbortController();
    const fake = fakeReader({
      render: async (out) => {
        writeFileSync(out, 'partial');
        controller.abort();
        return 5;
      },
    });
    const dir = workDir();
    await assert.rejects(
      processImage(
        { input, dir, op: { kind: 'convert', format: 'jpeg' } },
        {
          os: macOs(false),
          raw: LIBRAW,
          run: fake.run,
          signal: controller.signal,
        },
      ),
      { message: 'Cancelled' },
    );
    assert.deepEqual(leftIn(dir), []);

    // A signal that says it is aborted once the toning has begun: its
    // first looks are before the render, its later ones band by band.
    for (const after of [8, 9, 10, 12]) {
      let looks = 0;
      const signal = {
        get aborted() {
          return ++looks > after;
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as AbortSignal;
      const toning = workDir();
      await assert.rejects(
        processImage(
          { input, dir: toning, op: { kind: 'convert', format: 'jpeg' } },
          { os: macOs(false), raw: LIBRAW, run: fakeReader().run, signal },
        ),
        { message: 'Cancelled' },
      );
      assert.deepEqual(leftIn(toning), [], `after ${after}`);
    }
  });

  test(
    'a full disk says so, and leaves no part of the picture',
    { skip: !existsSync('/dev/full') && 'no /dev/full here' },
    async () => {
      const handle = await open('/dev/full', 'w');
      try {
        const writer = writeTiff16(handle, W, H, null);
        const error = await writer.write(sixteen(render)).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        assert.equal((error as NodeJS.ErrnoException).code, 'ENOSPC');
        assert.equal(
          plainError(error),
          'There isn’t enough free space to save it.',
        );
      } finally {
        await handle.close();
      }
    },
  );
});

describe(
  'the real program, stopped',
  { skip: process.platform === 'win32' && 'POSIX signals' },
  () => {
    test('a render cancelled reaches it as SIGTERM, and it leaves nothing', async () => {
      const program = path.join(root, 'fake-offlane-raw');
      const answer = JSON.stringify(facts({ previews: [] }));
      writeFileSync(
        program,
        [
          '#!/bin/sh',
          `case "$1" in`,
          `  identify) echo '${answer}'; exit 0 ;;`,
          `  render) trap 'rm -f "$3"; exit 5' TERM; echo partial > "$3"; while true; do sleep 0.05; done ;;`,
          'esac',
          'exit 1',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const controller = new AbortController();
      const dir = workDir();
      const going = processImage(
        { input, dir, op: { kind: 'convert', format: 'jpeg' } },
        { os: macOs(false), raw: { program }, signal: controller.signal },
      );
      setTimeout(() => controller.abort(), 400);
      await assert.rejects(going, { message: 'Cancelled' });
      // The program tidies up as it stops: give it a moment.
      for (let tries = 0; tries < 40 && leftIn(dir).length > 0; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(leftIn(dir), []);
    });
  },
);
