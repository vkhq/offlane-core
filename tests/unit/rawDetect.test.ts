// SPDX-License-Identifier: GPL-3.0-or-later
// Telling a camera RAW file from any other picture: by the marks some RAW
// kinds have, by the DNGVersion tag wherever a DNG's first directory is,
// and by the name for the kinds that are plain TIFF files inside. A real
// TIFF stays a TIFF, and a crafted one can't make the reader go astray.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import { fileKindOf } from '../../shared/fileKinds';
import {
  RAW_EXTENSIONS,
  isRawName,
  rawExtensionOf,
} from '../../shared/images/raw';
import { sniffImage } from '../../src/images/formats';
import { imageKindOf } from '../../src/images/kind';
import {
  type ByteSource,
  bytesSource,
  detectImage,
} from '../../src/images/raw/detect';
import manifest from '../../tools/images/convert-images/manifest';
import {
  ASCII,
  LONG,
  SHORT,
  dngLike,
  dngVersion,
  text,
  tiff,
} from '../fixtures/tiff';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'raw-detect-')));
after(() => rmSync(root, { recursive: true, force: true }));

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === 'string' ? [...part].map((c) => c.charCodeAt(0)) : part,
    ),
  );

/** Bytes padded out, as a real file's first part would be. */
const padded = (start: Uint8Array, length = 4096) => {
  const all = new Uint8Array(Math.max(length, start.length));
  all.set(start);
  return all;
};

const kindOf = (file: Uint8Array, name = 'picture') =>
  detectImage(bytesSource(file), name);

describe('RAW kinds with a mark of their own', () => {
  test('each is RAW, whatever it is called, with its usual ending', async () => {
    const cases: [Uint8Array, string][] = [
      [bytes([0, 0, 0, 24], 'ftypcrx ', [0, 0, 0, 1], 'crx isom'), 'cr3'],
      [bytes('FUJIFILMCCD-RAW 0201FF383501'), 'raf'],
      [bytes('IIRO', [8, 0, 0, 0]), 'orf'],
      [bytes('IIRS', [8, 0, 0, 0]), 'orf'],
      [bytes('MMOR', [0, 0, 0, 8]), 'orf'],
      [bytes('IIU\0', [8, 0, 0, 0]), 'rw2'],
      [bytes('II*\0', [16, 0, 0, 0], 'CR', [2, 0]), 'cr2'],
      [bytes('II', [0x1a, 0, 0, 0], 'HEAPCCDR'), 'crw'],
      [bytes('\0MRM', [0, 0, 0, 0]), 'mrw'],
      [bytes('FOVb', [0, 0, 2, 0]), 'x3f'],
    ];
    for (const [start, ending] of cases) {
      for (const name of [
        'photo',
        'photo.jpg',
        `IMG.${ending.toUpperCase()}`,
      ]) {
        const kind = await kindOf(padded(start), name);
        assert.equal(kind.format, 'raw', `${ending} named ${name}`);
        assert.equal(kind.rawExtension, ending, `${ending} named ${name}`);
      }
    }
  });

  test('the name picks between endings one mark is saved with', async () => {
    const rw2 = padded(bytes('IIU\0', [8, 0, 0, 0]));
    assert.equal((await kindOf(rw2, 'L100.RWL')).rawExtension, 'rwl');
    assert.equal((await kindOf(rw2, 'P100.rw2')).rawExtension, 'rw2');
    // A mark that says CR3 wins over a name that says otherwise.
    const cr3 = padded(bytes([0, 0, 0, 16], 'ftypcrx ', [0, 0, 0, 1]));
    assert.equal((await kindOf(cr3, 'IMG.NEF')).rawExtension, 'cr3');
  });

  test('a HEIC, an MP4 or a CR3-like brand elsewhere is not RAW', async () => {
    const heic = bytes([0, 0, 0, 24], 'ftypheic', [0, 0, 0, 0], 'mif1heic');
    assert.equal((await kindOf(padded(heic), 'a.cr3')).format, 'heic');
    const mp4 = bytes([0, 0, 0, 24], 'ftypisom', [0, 0, 0, 0], 'isomcrx ');
    assert.equal((await kindOf(padded(mp4), 'a.cr3')).format, null);
  });
});

describe('DNG files', () => {
  test('a DNGVersion tag makes it RAW, in either byte order and in BigTIFF', async () => {
    for (const options of [{}, { little: false }, { big: true }]) {
      const kind = await kindOf(dngLike(options), 'photo.tif');
      assert.equal(kind.format, 'raw', JSON.stringify(options));
      assert.equal(kind.rawExtension, 'dng');
      // The sub-picture is larger than the preview, and counted.
      assert.equal(kind.headerPixels, 64 * 48, JSON.stringify(options));
    }
  });

  test('its first directory is found well past the first 512 bytes', async () => {
    // The pictures go first, then the directory: 9 KB in.
    const late = dngLike({
      full: { width: 60, height: 50 },
      gap: 2000,
    });
    assert.ok(late.readUInt32LE(4) > 9000, 'the directory is far in');
    assert.equal(sniffImage(late.subarray(0, 512)), 'tiff');
    assert.equal((await kindOf(late, 'photo')).format, 'raw');
  });

  test('a GoPro file keeps its own ending; any other name gets .dng', async () => {
    assert.equal((await kindOf(dngLike(), 'GOPR.GPR')).rawExtension, 'gpr');
    assert.equal((await kindOf(dngLike(), 'a.NEF')).rawExtension, 'dng');
  });

  test('a DNG on disk is told from the file, read in bounded pieces', async () => {
    const file = path.join(root, 'phone.tif');
    writeFileSync(file, dngLike({ gap: 5000 }));
    const kind = await imageKindOf(file);
    assert.equal(kind.format, 'raw');
    assert.equal(kind.rawExtension, 'dng');
    // Nothing there, a folder and an empty file are nothing.
    assert.equal((await imageKindOf(path.join(root, 'gone.dng'))).format, null);
    const folder = path.join(root, 'folder.dng');
    mkdirSync(folder);
    assert.equal((await imageKindOf(folder)).format, null);
    const empty = path.join(root, 'empty.dng');
    writeFileSync(empty, '');
    assert.equal((await imageKindOf(empty)).format, null);
  });
});

describe('TIFF-based RAW files without a tag of their own', () => {
  const plain = () => tiff({ picture: { width: 6, height: 4 }, fields: [] });

  test('a TIFF named as a RAW file is RAW, in any case', async () => {
    for (const ending of ['nef', 'NEF', 'Arw', 'pef', 'SRW', '3fr', 'iiq']) {
      const kind = await kindOf(plain(), `DSC_0001.${ending}`);
      assert.equal(kind.format, 'raw', ending);
      assert.equal(kind.rawExtension, ending.toLowerCase());
    }
  });

  test('a RAW name on bytes of another kind goes by the bytes', async () => {
    const jpeg = await sharp({
      create: { width: 4, height: 4, channels: 3, background: '#fff' },
    })
      .jpeg()
      .toBuffer();
    assert.equal((await kindOf(jpeg, 'photo.nef')).format, 'jpeg');
    assert.equal((await kindOf(bytes('hello'), 'photo.dng')).format, null);
  });
});

describe('a real TIFF stays a TIFF', () => {
  test('LibTIFF’s, in either byte order, BigTIFF and pyramids included', async () => {
    const picture = sharp({
      create: { width: 40, height: 30, channels: 3, background: '#357' },
    });
    const made = [
      await picture.clone().tiff().toBuffer(),
      await picture.clone().tiff({ compression: 'lzw' }).toBuffer(),
      await picture.clone().tiff({ bigtiff: true }).toBuffer(),
      await picture
        .clone()
        .tiff({ pyramid: true, tile: true, tileWidth: 16, tileHeight: 16 })
        .toBuffer(),
    ];
    for (const [index, file] of made.entries()) {
      const kind = await kindOf(file, 'scan.tiff');
      assert.equal(kind.format, 'tiff', `made ${index}`);
      assert.equal(kind.rawExtension, null);
    }
    assert.deepEqual([...made[2].subarray(0, 4)], [0x49, 0x49, 43, 0]);
  });

  test('a scanner’s, with its maker, details and sub-pictures, big-endian', async () => {
    const scan = tiff(
      {
        picture: { width: 20, height: 10 },
        fields: [
          { tag: 271, type: ASCII, values: text('Scanner Maker') },
          { tag: 272, type: ASCII, values: text('Flatbed 9000') },
          { tag: 305, type: ASCII, values: text('Scan Software 2.1') },
        ],
        subs: [{ picture: { width: 5, height: 3 }, fields: [] }],
        exif: { fields: [{ tag: 0x9003, type: ASCII, values: text('x') }] },
      },
      { little: false },
    );
    assert.equal((await kindOf(scan, 'scan.TIF')).format, 'tiff');
  });
});

describe('a crafted TIFF can’t lead the reader astray', () => {
  /** A source that counts what is read, to show it stays small. */
  const counted = (file: Uint8Array) => {
    let total = 0;
    let reads = 0;
    const inner = bytesSource(file);
    const source: ByteSource = {
      size: file.length,
      read: async (at, length) => {
        reads++;
        const got = await inner.read(at, length);
        total += got.length;
        return got;
      },
    };
    return { source, read: () => ({ total, reads }) };
  };

  test('offsets past the end, inside the header or nowhere are a plain TIFF', async () => {
    for (const firstAt of [0, 4, 7, 0xfffffff0, 2 ** 32 - 1]) {
      const file = dngLike({ firstAt });
      assert.equal((await kindOf(file)).format, 'tiff', String(firstAt));
    }
    for (const firstAt of [0, 2 ** 52]) {
      const file = dngLike({ big: true, firstAt });
      assert.equal((await kindOf(file)).format, 'tiff', `big ${firstAt}`);
    }
  });

  test('a directory claiming 65,535 entries is read only as far as is sane', async () => {
    const file = Buffer.from(dngLike());
    const at = file.readUInt32LE(4);
    file.writeUInt16LE(0xffff, at);
    const { source, read } = counted(file);
    // Its real entries, the DNGVersion among them, are still found.
    assert.equal((await detectImage(source, 'x')).format, 'raw');
    assert.ok(read().total < 64 * 1024, `read ${read().total} bytes`);
  });

  test('sub-pictures pointing anywhere, at themselves or in great number', async () => {
    const huge = Array.from({ length: 5000 }, (_, i) => 8 + i * 2);
    const file = tiff({
      picture: { width: 4, height: 4 },
      fields: [dngVersion, { tag: 330, type: LONG, values: huge }],
    });
    const { source, read } = counted(file);
    const kind = await detectImage(source, 'x');
    assert.equal(kind.format, 'raw');
    assert.ok(read().reads < 60, `${read().reads} reads`);
    const loop = tiff({
      picture: { width: 4, height: 4 },
      fields: [
        dngVersion,
        { tag: 330, type: LONG, values: [0xffffffff, 3, 8] },
      ],
    });
    assert.equal((await kindOf(loop)).format, 'raw');
  });

  test('a size from the header too large for any camera is told, to be refused', async () => {
    const file = tiff({
      picture: { width: 4, height: 4 },
      fields: [dngVersion],
      subs: [
        {
          fields: [
            { tag: 256, type: LONG, values: [100_000] },
            { tag: 257, type: SHORT, values: [60_000] },
          ],
        },
      ],
    });
    assert.equal((await kindOf(file)).headerPixels, 6_000_000_000);
  });

  test('a header cut short, at any length, is never an error', async () => {
    const whole = dngLike();
    for (let length = 0; length < 64; length++) {
      const kind = await kindOf(whole.subarray(0, length), 'a.dng');
      assert.ok(
        kind.format === null || kind.format === 'tiff' || kind.format === 'raw',
      );
    }
    assert.equal((await kindOf(new Uint8Array())).format, null);
  });
});

describe('RAW files by their names, for pages and the launcher', () => {
  test('every RAW ending is an image, in any case', () => {
    for (const ending of RAW_EXTENSIONS) {
      assert.equal(fileKindOf(`IMG_0001.${ending}`), 'image');
      assert.equal(fileKindOf(`IMG_0001.${ending.toUpperCase()}`), 'image');
      assert.ok(isRawName(`a.${ending.toUpperCase()}`));
    }
    assert.equal(rawExtensionOf('/Photos/DSC.Nef'), 'nef');
    assert.equal(rawExtensionOf('notes.txt'), null);
    assert.equal(rawExtensionOf('.dng'), null);
    assert.equal(rawExtensionOf('dng'), null);
  });

  test('Convert Images is found by the RAW kinds people type', () => {
    for (const word of ['raw', 'dng', 'cr3', 'cr2', 'nef', 'arw', 'raf']) {
      assert.ok(manifest.keywords?.includes(word), word);
    }
  });
});
