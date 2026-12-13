import assert from 'node:assert/strict';
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import type { ImageOp } from '../../src/images/plan';
import type { OsImage } from '../../src/images/os-image';
import { processImage, readInput } from '../../src/images/work';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'image-work-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
/** A new, empty folder for one job's work. */
const workDir = () => mkdtempSync(path.join(root, `job-${made++}-`));

/** A file of these bytes. */
const file = (name: string, bytes: Uint8Array | string) => {
  const at = path.join(root, name);
  writeFileSync(at, bytes);
  return at;
};

/** Stands in for macOS's sips: "decodes" a HEIC by writing the PNG it was
 *  made from, and "encodes" one by copying the PNG it is given. */
function fakeOs(available = true) {
  const calls: string[] = [];
  const os: OsImage = {
    available: () => available,
    decode: async (input, output) => {
      calls.push(`decode ${path.basename(input)}`);
      await sharp({
        create: { width: 30, height: 20, channels: 3, background: '#0a0' },
      })
        .png()
        .toFile(output);
    },
    decodeRaw: async (input) => {
      calls.push(`decodeRaw ${path.basename(input)}`);
      throw new Error('No RAW here.');
    },
    encodeHeic: async (input, output, quality) => {
      calls.push(`encode ${path.basename(input)} ${quality}`);
      copyFileSync(input, output);
    },
  };
  return { os, calls };
}

const run = (input: string, op: ImageOp, os = fakeOs().os) =>
  processImage({ input, dir: workDir(), op }, { os });

const rgb = (width: number, height: number, background = '#c33') =>
  sharp({ create: { width, height, channels: 3, background } });

describe('image work on real files', () => {
  test('a PNG and a JPEG convert, the original untouched', async () => {
    const png = file('picture.png', await rgb(40, 30).png().toBuffer());
    const jpg = file('photo.jpg', await rgb(40, 30).jpeg().toBuffer());
    const result = await run(png, { kind: 'convert', format: 'webp' });
    assert.equal(result.ext, 'webp');
    assert.ok(result.file);
    assert.equal((await sharp(result.file).metadata()).format, 'webp');
    const back = await run(jpg, { kind: 'convert', format: 'png' });
    assert.equal((await sharp(back.file!).metadata()).format, 'png');
    assert.equal((await sharp(png).metadata()).format, 'png');
    assert.equal((await sharp(jpg).metadata()).format, 'jpeg');
  });

  test('a PNG keeps every colour it is given, however many', async () => {
    const data = Buffer.alloc(64 * 64 * 3);
    for (let i = 0; i < 64 * 64; i++) {
      data[i * 3] = (i % 64) * 4;
      data[i * 3 + 1] = Math.floor(i / 64) * 4;
      data[i * 3 + 2] = i % 251;
    }
    const raw = { width: 64, height: 64, channels: 3 as const };
    const png = file('many.png', await sharp(data, { raw }).png().toBuffer());
    const tiff = file(
      'many.tiff',
      await sharp(data, { raw }).tiff({ compression: 'lzw' }).toBuffer(),
    );
    for (const [input, op] of [
      [tiff, { kind: 'convert', format: 'png' }],
      [png, { kind: 'rotate', turn: 180, flip: false }],
    ] as [string, ImageOp][]) {
      const result = await run(input, op);
      assert.equal(result.ext, 'png');
      let back = sharp(result.file!);
      if (op.kind === 'rotate') back = back.rotate(180);
      assert.deepEqual(await back.removeAlpha().raw().toBuffer(), data);
    }
  });

  test('a HEIC goes through the operating system, both ways', async () => {
    const heic = new Uint8Array(64);
    heic.set([
      0,
      0,
      0,
      24,
      ...Buffer.from('ftypheic'),
      0,
      0,
      0,
      0,
      ...Buffer.from('mif1heic'),
    ]);
    const input = file('phone.heic', heic);
    const { os, calls } = fakeOs();
    const result = await run(input, { kind: 'convert', format: 'jpeg' }, os);
    assert.equal(result.ext, 'jpg');
    assert.deepEqual(calls, ['decode source.heic']);
    assert.equal((await sharp(result.file!).metadata()).width, 30);
    const back = await run(
      file('picture-for-heic.png', await rgb(20, 20).png().toBuffer()),
      { kind: 'convert', format: 'heic' },
      os,
    );
    assert.equal(back.ext, 'heic');
    assert.match(calls.at(-1)!, /^encode encode-0\.png 85$/);
    // Where the system can't, it says so.
    await assert.rejects(
      run(input, { kind: 'convert', format: 'png' }, fakeOs(false).os),
      /^Error: HEIC images can only be opened on a Mac\.$/,
    );
  });

  test('a corrupt, empty, wrongly named or missing file fails with one sentence', async () => {
    const jpeg = await rgb(64, 64).jpeg().toBuffer();
    const cases: [string, Uint8Array | string, RegExp][] = [
      ['cut.jpg', jpeg.subarray(0, jpeg.length / 2), /damaged or incomplete/],
      ['empty.png', '', /This file is empty\./],
      ['notes.jpg', 'Dear diary', /isn’t an image Offlane can read/],
      [
        'drawing.png',
        '<svg xmlns="http://www.w3.org/2000/svg"><image href="file:///etc/passwd"/></svg>',
        /SVG drawings aren’t supported/,
      ],
      ['pdf.png', '%PDF-1.7\n', /isn’t an image Offlane can read/],
    ];
    for (const [name, bytes, message] of cases) {
      await assert.rejects(
        run(file(name, bytes), { kind: 'convert', format: 'png' }),
        (error: Error) => {
          assert.match(error.message, message, name);
          assert.ok(!error.message.includes(root), 'no path in it');
          assert.ok(!error.message.includes('\n'), 'one line');
          return true;
        },
      );
    }
    await assert.rejects(
      run(path.join(root, 'gone.png'), { kind: 'convert', format: 'png' }),
      /may have been moved/,
    );
    await assert.rejects(
      run(root, { kind: 'convert', format: 'png' }),
      /isn’t a file/,
    );
  });

  test('a picture over the pixel limit is refused before it is decoded', async () => {
    // A small PNG whose header claims 20,000 × 20,000.
    const png = Buffer.from(await rgb(8, 8).png().toBuffer());
    png.writeUInt32BE(20_000, 16);
    png.writeUInt32BE(20_000, 20);
    png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
    await assert.rejects(
      run(file('huge.png', png), { kind: 'convert', format: 'jpeg' }),
      /too large to open: over 268 million pixels/,
    );
  });

  test('a PNG named .jpg is treated as the PNG it is', async () => {
    const input = file('misnamed.jpg', await rgb(10, 10).png().toBuffer());
    const result = await run(input, { kind: 'compress', quality: 80 });
    assert.equal(result.ext, 'png');
  });

  test('everything written stays in the job’s folder', async () => {
    const dir = workDir();
    const input = file('kept.png', await rgb(50, 50).png().toBuffer());
    const result = await processImage(
      { input, dir, op: { kind: 'convert', format: 'avif' } },
      { os: fakeOs().os },
    );
    assert.equal(path.dirname(result.file!), dir);
    assert.deepEqual(readdirSync(dir), [path.basename(result.file!)]);
  });

  test('a picture smaller than a sniff works; a large non-picture is refused', async () => {
    const tiny = await rgb(1, 1).png().toBuffer();
    assert.ok(tiny.length < 512);
    const result = await run(file('dot.png', tiny), {
      kind: 'convert',
      format: 'webp',
    });
    assert.equal(result.ext, 'webp');
    await assert.rejects(
      readInput(file('video.jpg', Buffer.alloc(4 * 1024 * 1024, 7))),
      /isn’t an image Offlane can read/,
    );
  });

  test('reading checks the file once it is open', async () => {
    await assert.rejects(readInput('relative.png'), /Can’t read that file/);
    const png = await rgb(3, 3).png().toBuffer();
    const bytes = await readInput(file('whole.png', png));
    assert.ok(bytes.equals(png));
  });

  test('cancelled between steps, it stops', async () => {
    const controller = new AbortController();
    controller.abort();
    const input = file('stop.png', await rgb(10, 10).png().toBuffer());
    await assert.rejects(
      processImage(
        { input, dir: workDir(), op: { kind: 'convert', format: 'png' } },
        { os: fakeOs().os, signal: controller.signal },
      ),
      /^Error: Cancelled$/,
    );
  });
});
