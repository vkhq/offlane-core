// SPDX-License-Identifier: GPL-3.0-or-later
// Camera RAW files through the image tools, with macOS's sips stood in for
// by a fake that writes the TIFF sips would. A DNG once came out as its
// tiny preview, as sharp read it; these show it never reaches sharp, comes
// out at its full size, upright once, with its details, and as a JPEG (or
// the format chosen), never as a RAW file.
import assert from 'node:assert/strict';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import { listExif } from '../../src/images/exif';
import {
  RAW_UNREADABLE,
  type OsImage,
  sipsImage,
  sipsRawTimeoutMs,
} from '../../src/images/os-image';
import {
  type ImageOp,
  ImageError,
  RAW_CLEAN_COPY,
  maxPixels,
  planImage,
  tooLarge,
} from '../../src/images/plan';
import {
  RAW_NEEDS_MAC,
  openRaw,
  withExifChunk,
} from '../../src/images/raw/decode';
import { bytesSource } from '../../src/images/raw/detect';
import { MAX_EXIF, exifFromTiff } from '../../src/images/raw/details';
import { plannedExtension } from '../../src/images/run';
import { processImage } from '../../src/images/work';
import {
  ASCII,
  type Directory,
  LONG,
  RATIONAL,
  SHORT,
  UNDEFINED,
  dngLike,
  text,
  tiff,
} from '../fixtures/tiff';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'raw-decode-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const workDir = () => mkdtempSync(path.join(root, `job-${made++}-`));

const file = (name: string, bytes: Uint8Array) => {
  const at = path.join(root, name);
  writeFileSync(at, bytes);
  return at;
};

/** The details sips writes into its TIFF: camera, exposure, date, maker's
 *  notes and a place. */
const sipsDetails = (
  orientation: number,
): Pick<Directory, 'fields' | 'exif' | 'gps'> => ({
  fields: [
    { tag: 271, type: ASCII, values: text('Camera Maker') },
    { tag: 272, type: ASCII, values: text('Model One') },
    { tag: 274, type: SHORT, values: [orientation] },
    { tag: 305, type: ASCII, values: text('Camera Firmware 1.0') },
  ],
  exif: {
    fields: [
      { tag: 0x829a, type: RATIONAL, values: [1, 250] },
      { tag: 0x9003, type: ASCII, values: text('2026:12:01 10:20:30') },
      { tag: 0x927c, type: UNDEFINED, values: Array(300).fill(7) },
    ],
  },
  gps: {
    fields: [{ tag: 1, type: ASCII, values: text('N') }],
  },
});

/** A TIFF as sips makes one of a RAW file: the picture as stored, 64 × 48,
 *  with its orientation and details. */
const sipsTiff = (orientation = 1) =>
  tiff({
    picture: { width: 64, height: 48, colour: [10, 120, 200] },
    ...sipsDetails(orientation),
  });

/** Stands in for sips. `decodeRaw` writes `made()` as the TIFF, after
 *  checking it was given a copy of the RAW file, never the file itself. */
function fakeOs(made: () => Promise<Uint8Array> | Uint8Array = sipsTiff) {
  const calls: string[] = [];
  const copies: Buffer[] = [];
  const os: OsImage = {
    available: () => true,
    decode: () => Promise.reject(new Error('Not this.')),
    decodeRaw: async (input, output) => {
      calls.push(path.basename(input));
      copies.push(readFileSync(input));
      writeFileSync(output, await made());
    },
    encodeHeic: async (input, output) => {
      calls.push(`encode ${path.basename(input)}`);
      copyFileSync(input, output);
    },
  };
  return { os, calls, copies };
}

const run = (input: string, op: ImageOp, os: OsImage = fakeOs().os) =>
  processImage({ input, dir: workDir(), op }, { os });

const sizeOf = async (at: string) => {
  const meta = await sharp(at).metadata();
  return [meta.width, meta.height];
};

describe('a DNG is converted at its full size, not as its preview', () => {
  test('sharp once read only its 8 × 6 preview; now macOS decodes it', async () => {
    const dng = dngLike();
    // What sharp makes of the file itself: the preview. This is why a RAW
    // file must never be given to it.
    assert.deepEqual(
      [
        (await sharp(dng).metadata()).width,
        (await sharp(dng).metadata()).height,
      ],
      [8, 6],
    );
    const input = file('phone.dng', dng);
    const { os, calls, copies } = fakeOs();
    const result = await run(input, { kind: 'convert', format: 'jpeg' }, os);
    assert.equal(result.ext, 'jpg');
    assert.deepEqual(await sizeOf(result.file!), [64, 48]);
    assert.deepEqual(calls, ['source.dng']);
    // macOS was given the very bytes checked, in a file of the job's own.
    assert.deepEqual(copies[0], dng);
    // The original is as it was.
    assert.deepEqual(readFileSync(input), dng);
  });

  test('also big-endian, BigTIFF, named .tif, or with its directory far in', async () => {
    const cases: [string, Uint8Array][] = [
      ['motorola.dng', dngLike({ little: false })],
      ['big.dng', dngLike({ big: true })],
      ['renamed.tif', dngLike()],
      ['late.DNG', dngLike({ gap: 3000 })],
    ];
    for (const [name, bytes] of cases) {
      const { os, calls } = fakeOs();
      const result = await run(
        file(name, bytes),
        { kind: 'convert', format: 'png' },
        os,
      );
      assert.deepEqual(await sizeOf(result.file!), [64, 48], name);
      assert.deepEqual(calls, ['source.dng'], name);
    }
  });

  test('a TIFF named as a NEF goes to macOS with its own ending', async () => {
    const { os, calls } = fakeOs();
    const nef = tiff({ picture: { width: 8, height: 6 }, fields: [] });
    await run(file('DSC_1.NEF', nef), { kind: 'convert', format: 'jpeg' }, os);
    assert.deepEqual(calls, ['source.nef']);
  });

  test('a CR3 gets past the first check, which once refused it', async () => {
    const cr3 = new Uint8Array(2048);
    cr3.set([0, 0, 0, 24, ...Buffer.from('ftypcrx '), 0, 0, 0, 1]);
    const { os, calls } = fakeOs();
    const result = await run(
      file('IMG_1.CR3', cr3),
      { kind: 'convert', format: 'jpeg' },
      os,
    );
    assert.deepEqual(calls, ['source.cr3']);
    assert.deepEqual(await sizeOf(result.file!), [64, 48]);
  });
});

describe('what each image tool makes of a RAW file', () => {
  const dng = () => file(`raw-${made++}.dng`, dngLike());
  const ops: [ImageOp, string, RegExp | null][] = [
    [
      { kind: 'resize', width: 32 },
      'jpg',
      /^Saved as JPEG, as Offlane can’t make RAW files\.$/,
    ],
    [{ kind: 'compress', quality: 80 }, 'jpg', /^Saved as JPEG/],
    [{ kind: 'rotate', turn: 90, flip: false }, 'jpg', /^Saved as JPEG/],
    [
      {
        kind: 'strip',
        drop: { location: true, camera: false, dateTime: false },
      },
      'jpg',
      /^RAW files aren’t changed\. This is a clean copy\.$/,
    ],
    [{ kind: 'convert', format: 'png' }, 'png', null],
    [{ kind: 'convert', format: 'webp' }, 'webp', null],
    [
      { kind: 'convert', format: 'tiff' },
      'tiff',
      /^TIFF files made here don’t keep the camera details and dates\.$/,
    ],
    [{ kind: 'convert', format: 'avif' }, 'avif', null],
  ];

  test('a JPEG where a tool keeps the format, else the format chosen', async () => {
    for (const [op, ext, note] of ops) {
      const result = await run(dng(), op);
      assert.equal(result.ext, ext, op.kind);
      assert.ok(result.file, op.kind);
      const format = (await sharp(result.file).metadata()).format;
      assert.equal(
        format,
        ext === 'jpg' ? 'jpeg' : ext === 'avif' ? 'heif' : ext,
      );
      if (note) assert.match(result.note ?? '', note, op.kind);
      else assert.equal(result.note, undefined, op.kind);
      // Named before the work as it turns out.
      assert.equal(plannedExtension('raw', op), ext);
    }
  });

  test('HEIC is made by macOS from the decoded picture', async () => {
    const { os, calls } = fakeOs();
    const result = await run(dng(), { kind: 'convert', format: 'heic' }, os);
    assert.equal(result.ext, 'heic');
    assert.deepEqual(calls, ['source.dng', 'encode encode-0.png']);
  });

  test('PNG, TIFF and what macOS makes a HEIC of keep 16 bits; a JPEG keeps all its colour', async () => {
    const deep = await sharp({
      create: { width: 64, height: 48, channels: 3, background: '#3a7' },
    })
      .toColourspace('rgb16')
      .tiff()
      .toBuffer();
    const { os } = fakeOs();
    let between: string | undefined;
    const mac: typeof os = {
      ...os,
      decodeRaw: async (_input, output) => writeFileSync(output, deep),
      encodeHeic: async (input, output, quality, signal) => {
        between = (await sharp(input).metadata()).depth;
        return os.encodeHeic(input, output, quality, signal);
      },
    };
    for (const format of ['png', 'tiff'] as const) {
      const result = await run(dng(), { kind: 'convert', format }, mac);
      assert.equal((await sharp(result.file!).metadata()).depth, 'ushort');
    }
    await run(dng(), { kind: 'convert', format: 'heic' }, mac);
    assert.equal(between, 'ushort');
    const jpeg = await run(dng(), { kind: 'convert', format: 'jpeg' }, mac);
    const meta = await sharp(jpeg.file!).metadata();
    assert.equal(meta.chromaSubsampling, '4:4:4');
  });

  test('resized to a width, or saved at its own size, never kept as RAW', async () => {
    const smaller = await run(dng(), { kind: 'resize', width: 32 });
    assert.deepEqual(await sizeOf(smaller.file!), [32, 24]);
    const same = await run(dng(), { kind: 'resize', width: 3840 });
    assert.equal(same.ext, 'jpg');
    assert.deepEqual(await sizeOf(same.file!), [64, 48]);
    assert.match(same.note!, /Already 64 px wide, so it wasn’t enlarged\./);
  });

  test('the plan never copies a RAW file, nor writes one', () => {
    const facts = {
      format: 'raw' as const,
      width: 6000,
      height: 4000,
      pages: 1,
      hasAlpha: false,
      hasExif: true,
    };
    const all: ImageOp[] = [
      ...ops.map(([op]) => op),
      { kind: 'resize', width: 8000 },
      { kind: 'strip', drop: { location: true, camera: true, dateTime: true } },
    ];
    for (const op of all) {
      const plan = planImage(op, facts);
      assert.equal(plan.copy, false, op.kind);
      if (!plan.copy) assert.notEqual(plan.out, 'raw');
    }
    const compress = planImage({ kind: 'compress', quality: 60 }, facts);
    assert.ok(!compress.copy);
    assert.deepEqual(compress.encodings, [
      { format: 'jpeg', options: { quality: 60, mozjpeg: true } },
    ]);
    const kept = planImage({ kind: 'rotate', turn: 180, flip: false }, facts);
    assert.ok(!kept.copy);
    assert.deepEqual(kept.encodings, [
      {
        format: 'jpeg',
        options: { quality: 95, chromaSubsampling: '4:4:4', mozjpeg: true },
      },
    ]);
  });
});

describe('upright once, with its details', () => {
  /** A TIFF of a picture with a red corner where it was stored top left,
   *  and the orientation `orientation`, made as libtiff makes one. */
  const marked = (orientation: number) =>
    sharp({
      create: { width: 60, height: 40, channels: 3, background: '#0000ff' },
    })
      .composite([
        {
          input: {
            create: {
              width: 10,
              height: 10,
              channels: 3,
              background: '#ff0000',
            },
          },
          left: 0,
          top: 0,
        },
      ])
      .withMetadata({ orientation })
      .tiff()
      .toBuffer();

  /** The colour of the pixel at (x, y), as "r" or "b". */
  const colourAt = async (at: string, x: number, y: number) => {
    const { data, info } = await sharp(at)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const index = (y * info.width + x) * info.channels;
    return data[index] > 128 ? 'r' : 'b';
  };

  test('a picture macOS says is turned is turned once, and said to be upright', async () => {
    // 6: the stored picture is shown turned a quarter clockwise, so its
    // top left corner is shown top right.
    const { os } = fakeOs(() => marked(6));
    const result = await run(
      file(`turned-${made++}.dng`, dngLike()),
      { kind: 'convert', format: 'png' },
      os,
    );
    assert.deepEqual(await sizeOf(result.file!), [40, 60]);
    assert.equal(await colourAt(result.file!, 35, 3), 'r');
    assert.equal(await colourAt(result.file!, 3, 3), 'b');
    assert.equal(await colourAt(result.file!, 35, 56), 'b');
    const orientation = (await sharp(result.file!).metadata()).orientation;
    assert.ok(orientation === undefined || orientation === 1);
    // Rotate Images turns it from there, once more, only as asked.
    const turned = await run(
      file(`turned-${made++}.dng`, dngLike()),
      { kind: 'rotate', turn: 90, flip: false },
      os,
    );
    assert.deepEqual(await sizeOf(turned.file!), [60, 40]);
    assert.equal(await colourAt(turned.file!, 56, 35), 'r');
  });

  test('its camera, exposure, date and place are kept; the maker’s notes aren’t', async () => {
    const { os } = fakeOs(() => sipsTiff(6));
    const result = await run(
      file(`details-${made++}.dng`, dngLike()),
      { kind: 'convert', format: 'jpeg' },
      os,
    );
    // Turned by the orientation, once.
    assert.deepEqual(await sizeOf(result.file!), [48, 64]);
    const meta = await sharp(result.file!).metadata();
    assert.ok(meta.orientation === undefined || meta.orientation === 1);
    const listed = listExif(meta.exif!);
    assert.ok(listed);
    for (const tag of [0x010f, 0x0110, 0x0131]) {
      assert.ok(listed.ifd0.includes(tag), tag.toString(16));
    }
    assert.ok(listed.exif.includes(0x829a));
    assert.ok(listed.exif.includes(0x9003));
    assert.ok(!listed.exif.includes(0x927c), 'no maker’s notes');
    assert.ok(listed.gps.includes(1));
    const words = meta.exif!.toString('latin1');
    assert.ok(words.includes('Camera Maker'));
    assert.ok(words.includes('2026:12:01 10:20:30'));
  });

  test('Remove Metadata takes out what is asked, and keeps the rest', async () => {
    const { os } = fakeOs(() => sipsTiff(1));
    const result = await run(
      file(`clean-${made++}.dng`, dngLike()),
      {
        kind: 'strip',
        drop: { location: true, camera: false, dateTime: false },
      },
      os,
    );
    assert.equal(result.note, RAW_CLEAN_COPY);
    const listed = listExif((await sharp(result.file!).metadata()).exif!);
    assert.ok(listed);
    assert.ok(!listed.ifd0.includes(0x8825), 'no place');
    assert.ok(listed.ifd0.includes(0x010f), 'the camera stays');
    const bare = await run(
      file(`bare-${made++}.dng`, dngLike()),
      { kind: 'strip', drop: { location: true, camera: true, dateTime: true } },
      os,
    );
    assert.equal((await sharp(bare.file!).metadata()).exif, undefined);
  });

  test('a TIFF at 16 bits a channel stays at 16 bits until a tool writes it', async () => {
    const deep = tiff({
      picture: { width: 30, height: 20, colour: [128, 128, 128], depth: 16 },
      fields: [],
    });
    assert.equal((await sharp(deep).metadata()).depth, 'ushort');
    const at = file(`deep-${made++}.tiff`, deep);
    const png = await openRaw(at);
    assert.equal((await sharp(png).metadata()).depth, 'ushort');
    const { os } = fakeOs(() => deep);
    const result = await run(
      file(`deep-${made++}.dng`, dngLike()),
      { kind: 'convert', format: 'jpeg' },
      os,
    );
    assert.deepEqual(await sizeOf(result.file!), [30, 20]);
  });
});

describe('sizes, before and after macOS', () => {
  test('a header saying it is too large is refused before macOS opens it', async () => {
    const huge = tiff({
      picture: { width: 4, height: 4 },
      fields: [{ tag: 0xc612, type: 1, values: [1, 4, 0, 0] }],
      subs: [
        {
          fields: [
            { tag: 256, type: LONG, values: [40_000] },
            { tag: 257, type: LONG, values: [30_000] },
          ],
        },
      ],
    });
    const { os, calls } = fakeOs();
    await assert.rejects(
      run(file('huge.dng', huge), { kind: 'convert', format: 'jpeg' }, os),
      { message: tooLarge },
    );
    assert.deepEqual(calls, []);
  });

  test('a picture macOS makes too large is refused, whatever the header said', async () => {
    // A TIFF that says 20,000 × 20,000: only its header is ever read.
    const side = 20_000;
    assert.ok(side * side > maxPixels);
    const claim = tiff({
      fields: [
        { tag: 256, type: LONG, values: [side] },
        { tag: 257, type: LONG, values: [side] },
        { tag: 258, type: SHORT, values: [8] },
        { tag: 259, type: SHORT, values: [1] },
        { tag: 262, type: SHORT, values: [1] },
        { tag: 273, type: LONG, values: [8] },
        { tag: 278, type: LONG, values: [side] },
        { tag: 279, type: LONG, values: [side * side] },
      ],
    });
    const { os } = fakeOs(() => claim);
    await assert.rejects(
      run(file('liar.dng', dngLike()), { kind: 'convert', format: 'jpeg' }, os),
      { message: tooLarge },
    );
  });
});

describe('what a person is told', () => {
  test('without macOS, a camera RAW file macOS can’t read, or a bad decode', async () => {
    const dng = () => file(`said-${made++}.dng`, dngLike());
    const noMac: OsImage = { ...fakeOs().os, available: () => false };
    await assert.rejects(
      run(dng(), { kind: 'convert', format: 'jpeg' }, noMac),
      {
        message: RAW_NEEDS_MAC,
      },
    );
    const refusing: OsImage = {
      ...fakeOs().os,
      decodeRaw: () => Promise.reject(new ImageError(RAW_UNREADABLE)),
    };
    await assert.rejects(
      run(dng(), { kind: 'convert', format: 'jpeg' }, refusing),
      { message: 'macOS can’t open this camera’s RAW files yet.' },
    );
    // Something that isn't a TIFF back is a damaged file, not an image.
    const { os } = fakeOs(() =>
      sharp({
        create: { width: 4, height: 4, channels: 3, background: '#000' },
      })
        .png()
        .toBuffer(),
    );
    await assert.rejects(run(dng(), { kind: 'convert', format: 'jpeg' }, os), {
      message: 'This image is damaged or incomplete.',
    });
  });

  test('the words fit: short, plain, with no path in them', () => {
    for (const words of [RAW_UNREADABLE, RAW_NEEDS_MAC, RAW_CLEAN_COPY]) {
      assert.ok(words.length < 60, words);
      assert.ok(!words.includes('/'), words);
      assert.match(words, /\.$/);
    }
  });

  test('sips is given the RAW copy to make a TIFF of, with longer to do it', async () => {
    const calls: { args: string[]; timeoutMs?: number }[] = [];
    let answer = { code: 0, killed: false, timedOut: false };
    const output = file('made.tiff', new Uint8Array([1]));
    const os = sipsImage(async (_program, args, options) => {
      calls.push({ args, timeoutMs: options?.timeoutMs });
      return { ...answer, stderrTail: [] };
    });
    await os.decodeRaw('/t/source.cr3', output);
    assert.deepEqual(calls[0], {
      args: ['-s', 'format', 'tiff', '/t/source.cr3', '--out', output],
      timeoutMs: sipsRawTimeoutMs,
    });
    assert.equal(sipsRawTimeoutMs, 180_000);
    answer = { code: 1, killed: false, timedOut: false };
    await assert.rejects(os.decodeRaw('/t/source.cr3', output), {
      message: RAW_UNREADABLE,
    });
    answer = { code: null as unknown as number, killed: true, timedOut: true };
    await assert.rejects(os.decodeRaw('/t/source.cr3', output), {
      message: 'This image took too long to open.',
    });
    const controller = new AbortController();
    controller.abort();
    answer = { code: null as unknown as number, killed: true, timedOut: false };
    await assert.rejects(
      os.decodeRaw('/t/source.cr3', output, controller.signal),
      { message: 'Cancelled' },
    );
    // Nothing written is a failure too.
    answer = { code: 0, killed: false, timedOut: false };
    await assert.rejects(
      os.decodeRaw('/t/source.cr3', path.join(root, 'not-made.tiff')),
      { message: RAW_UNREADABLE },
    );
    await assert.rejects(os.decodeRaw('source.cr3', output), /absolute/);
  });
});

describe('the details taken from macOS’s TIFF', () => {
  test('read safely: cut short, looping or crafted, it is null or bounded', async () => {
    const whole = sipsTiff(1);
    assert.ok(await exifFromTiff(bytesSource(whole)));
    for (let length = 0; length < whole.length; length += 7) {
      const block = await exifFromTiff(bytesSource(whole.subarray(0, length)));
      assert.ok(block === null || block.length <= MAX_EXIF);
    }
    // An EXIF pointer to IFD0 itself, and a GPS one to the same place.
    const loop = Buffer.from(whole);
    const first = loop.readUInt32LE(4);
    const count = loop.readUInt16LE(first);
    for (let i = 0; i < count; i++) {
      const at = first + 2 + i * 12;
      if (loop.readUInt16LE(at) === 0x8769) loop.writeUInt32LE(first, at + 8);
    }
    const block = await exifFromTiff(bytesSource(loop));
    assert.ok(block === null || block.length <= MAX_EXIF);
    // Not a TIFF, or a BigTIFF, gives none.
    assert.equal(
      await exifFromTiff(bytesSource(Buffer.from('hello there'))),
      null,
    );
    assert.equal(await exifFromTiff(bytesSource(dngLike({ big: true }))), null);
  });

  test('a long value is left out, and the whole is never more than a JPEG holds', async () => {
    const long = tiff({
      picture: { width: 2, height: 2 },
      fields: [{ tag: 271, type: ASCII, values: text('Maker') }],
      exif: {
        fields: [
          { tag: 0x9286, type: UNDEFINED, values: Array(5000).fill(65) },
          ...Array.from({ length: 20 }, (_, i) => ({
            tag: 0xa000 + i,
            type: UNDEFINED,
            values: Array(4000).fill(66),
          })),
        ],
      },
    });
    const block = await exifFromTiff(bytesSource(long));
    // Twenty values of 4,000 bytes are more than the most kept: none.
    assert.equal(block, null);
    const fewer = tiff({
      picture: { width: 2, height: 2 },
      fields: [{ tag: 271, type: ASCII, values: text('Maker') }],
      exif: {
        fields: [
          { tag: 0x9286, type: UNDEFINED, values: Array(5000).fill(65) },
        ],
      },
    });
    const kept = await exifFromTiff(bytesSource(fewer));
    assert.ok(kept);
    const listed = listExif(kept);
    assert.ok(listed);
    assert.ok(!listed.exif.includes(0x9286));
    assert.ok(listed.ifd0.includes(0x0112), 'said to be upright');
  });

  test('an eXIf chunk goes where a PNG’s details are read from', async () => {
    const png = await sharp({
      create: { width: 3, height: 2, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    const exif = await exifFromTiff(bytesSource(sipsTiff(1)));
    const withIt = withExifChunk(png, exif!);
    const meta = await sharp(withIt).metadata();
    assert.ok(meta.exif?.toString('latin1').includes('Model One'));
    assert.throws(() => withExifChunk(Buffer.from('not a png'), exif!));
  });
});
