// SPDX-License-Identifier: GPL-3.0-or-later
// The 16-bit TIFFs of a LibRaw render: what is written reads back exactly,
// in either byte order, and a TIFF of any other shape, or whose numbers
// don't fit its own size, is refused before anything is read by them.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import { parseRender } from '../../src/images/raw/answers';
import {
  ROWS_PER_STRIP,
  TiffShapeError,
  readRows,
  readTiff16,
  writeTiff16,
} from '../../src/images/raw/tiff16';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'raw-tiff16-')));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;

/** Writes rows of `width` × `height`, each value from its place, and gives
 *  the file and the values. */
async function written(
  width: number,
  height: number,
  icc: Uint8Array | null = null,
) {
  const file = path.join(root, `made-${made++}.tiff`);
  const values = Uint16Array.from(
    { length: width * height * 3 },
    (_, i) => (i * 7919) % 65536,
  );
  const handle = await open(file, 'wx');
  const writer = writeTiff16(handle, width, height, icc);
  // In uneven bands, as a caller might.
  for (let row = 0; row < height; row += 37) {
    const rows = Math.min(37, height - row);
    await writer.write(values.slice(row * width * 3, (row + rows) * width * 3));
  }
  await writer.finish();
  await handle.close();
  return { file, values };
}

async function readAll(file: string, maxPixels = 1e9) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    const tiff = await readTiff16(handle, info.size, maxPixels);
    return { tiff, rows: await readRows(handle, tiff, 0, tiff.height) };
  } finally {
    await handle.close();
  }
}

/** A TIFF of 16-bit RGB, built by hand, big-endian unless `little`, with
 *  fields changed or added as given. */
function handMade({
  little = false,
  width = 4,
  height = 3,
  fields = {} as Record<number, [number, number[]]>,
} = {}): Buffer {
  const pixels = width * height * 6;
  const base: Record<number, [number, number[]]> = {
    256: [3, [width]],
    257: [3, [height]],
    258: [3, [16, 16, 16]],
    259: [3, [1]],
    262: [3, [2]],
    273: [4, [0]],
    277: [3, [3]],
    278: [3, [height]],
    279: [4, [pixels]],
    ...fields,
  };
  const tags = Object.keys(base)
    .map(Number)
    .sort((a, b) => a - b);
  const ifdAt = 8 + pixels;
  const extraAt = ifdAt + 2 + tags.length * 12 + 4;
  const out = Buffer.alloc(extraAt + 64);
  const u16 = (v: number, at: number) =>
    little ? out.writeUInt16LE(v, at) : out.writeUInt16BE(v, at);
  const u32 = (v: number, at: number) =>
    little ? out.writeUInt32LE(v, at) : out.writeUInt32BE(v, at);
  out.write(little ? 'II' : 'MM', 0, 'latin1');
  u16(42, 2);
  u32(ifdAt, 4);
  for (let i = 0; i < width * height * 3; i++) u16(i * 1000, 8 + i * 2);
  u16(tags.length, ifdAt);
  let extra = extraAt;
  tags.forEach((tag, index) => {
    const [type, values] = base[tag];
    const at = ifdAt + 2 + index * 12;
    u16(tag, at);
    u16(type, at + 2);
    u32(values.length, at + 4);
    const size = type === 3 ? 2 : 4;
    const value = tag === 273 ? values.map(() => 8) : values;
    const write = (v: number, place: number) =>
      size === 2 ? u16(v, place) : u32(v, place);
    if (values.length * size <= 4)
      value.forEach((v, i) => write(v, at + 8 + i * size));
    else {
      u32(extra, at + 8);
      value.forEach((v, i) => write(v, extra + i * size));
      extra += values.length * size;
    }
  });
  return out;
}

const refused = async (bytes: Buffer, maxPixels = 1e9) => {
  const file = path.join(root, `hostile-${made++}.tiff`);
  writeFileSync(file, bytes);
  await assert.rejects(readAll(file, maxPixels), TiffShapeError);
};

describe('what is written', () => {
  test('reads back exactly, with its colour profile', async () => {
    const icc = Uint8Array.from({ length: 333 }, (_, i) => i % 251);
    const { file, values } = await written(101, ROWS_PER_STRIP * 2 + 5, icc);
    const { tiff, rows } = await readAll(file);
    assert.deepEqual(rows, values);
    assert.deepEqual(new Uint8Array(tiff.icc!), icc);
  });

  test('is a TIFF others read, at 16 bits, upright', async () => {
    const { file } = await written(40, 30);
    const meta = await sharp(file).metadata();
    assert.equal(meta.format, 'tiff');
    assert.equal(meta.depth, 'ushort');
    assert.equal(meta.width, 40);
    assert.equal(meta.orientation, 1);
  });

  test('more rows than it is tall, or too few, are refused', async () => {
    const handle = await open(path.join(root, `short-${made++}.tiff`), 'wx');
    const writer = writeTiff16(handle, 2, 2, null);
    await writer.write(new Uint16Array(6));
    await assert.rejects(writer.finish(), TiffShapeError);
    await assert.rejects(writer.write(new Uint16Array(12)), TiffShapeError);
    await handle.close();
  });
});

describe('what is read', () => {
  test('big-endian too', async () => {
    const file = path.join(root, `big-${made++}.tiff`);
    writeFileSync(file, handMade());
    const { rows } = await readAll(file);
    assert.deepEqual([...rows.subarray(0, 4)], [0, 1000, 2000, 3000]);
  });

  test('a hand-made TIFF of the right shape is read', async () => {
    const file = path.join(root, `little-${made++}.tiff`);
    writeFileSync(file, handMade({ little: true }));
    await readAll(file);
  });

  test('anything of another shape is refused', async () => {
    await refused(Buffer.from('not a tiff at all'));
    await refused(Buffer.alloc(0));
    await refused(handMade({ fields: { 258: [3, [8, 8, 8]] } }));
    await refused(handMade({ fields: { 259: [3, [5]] } }));
    await refused(handMade({ fields: { 262: [3, [1]] } }));
    await refused(handMade({ fields: { 277: [3, [4]] } }));
    await refused(handMade({ fields: { 284: [3, [2]] } }));
    await refused(handMade({ fields: { 339: [3, [3, 3, 3]] } }));
    await refused(handMade({ fields: { 338: [3, [2]] } }));
  });

  test('numbers that don’t fit its own size are refused', async () => {
    // A strip longer than said, one past the end, one too many.
    await refused(handMade({ fields: { 279: [4, [999]] } }));
    await refused(handMade({ fields: { 273: [4, [0, 0]] } }));
    const past = handMade();
    await refused(past.subarray(0, 40));
    // The directory pointing past the end.
    const pointing = handMade();
    pointing.writeUInt32BE(0x7ffffff0, 4);
    await refused(pointing);
    // A field whose values would be read from far beyond.
    await refused(handMade({ fields: { 34675: [4, [1, 2, 3, 4, 5]] } }));
  });

  test('a picture over the limit is refused by its header, before its rows', async () => {
    await refused(handMade({ width: 4, height: 3 }), 11);
    await refused(handMade({ fields: { 256: [4, [0]] } }));
  });

  test('a directory with too many fields, or one twice, is refused', async () => {
    const many = handMade();
    const ifd = many.readUInt32BE(4);
    many.writeUInt16BE(5000, ifd);
    await refused(many);
    // Fields 300 and 301 come last, in order: the second is made another
    // 300.
    const twice = handMade({ fields: { 300: [3, [1]], 301: [3, [1]] } });
    twice.writeUInt16BE(300, twice.readUInt32BE(4) + 2 + 10 * 12);
    await refused(twice);
  });
});

describe('what render says', () => {
  test('its size, or nothing, or it is refused', () => {
    assert.deepEqual(parseRender('{"width":10,"height":20}'), {
      width: 10,
      height: 20,
    });
    assert.equal(parseRender(''), null);
    assert.equal(parseRender('{}'), null);
    assert.equal(parseRender('{"width":10}'), undefined);
    assert.equal(parseRender('{"width":-1,"height":2}'), undefined);
    assert.equal(parseRender('{"width":100000,"height":100000}'), undefined);
    assert.equal(parseRender('progress 40%'), undefined);
  });
});
