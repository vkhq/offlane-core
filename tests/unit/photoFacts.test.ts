// SPDX-License-Identifier: GPL-3.0-or-later
// When a photo was taken and by which camera, from its EXIF, in each kind
// of file the reader knows; and Batch Rename's Date Taken and Camera, with
// the file's own date where there is no date taken, said in the row, and
// the camera RAW reader asked only for a RAW file nothing else could read.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import {
  cameraForName,
  newName,
  type RenameFile,
  type RenameSettings,
} from '../../shared/rename/modes';
import { orderFiles } from '../../shared/rename/order';
import {
  noteWords,
  planRenames,
  problemWords,
} from '../../shared/rename/problems';
import type { run } from '../../src/engine/runner';
import { RawReader } from '../../src/engines/libraw';
import { photoFacts, takenOf } from '../../src/images/photoFacts';
import { bytesSource } from '../../src/images/raw/detect';
import { renameInfo } from '../../src/tools/renameInfo';
import { ASCII, text, tiff } from '../fixtures/tiff';

const EXIF = {
  IFD0: { Make: 'Canon', Model: 'Canon EOS R5' },
  IFD2: {
    DateTimeOriginal: '2026:12:12 09:30:05',
    LensModel: 'RF24-105mm F4 L IS USM',
  },
};
const R5 = {
  taken: '2026-12-12T09:30:05',
  make: 'Canon',
  model: 'Canon EOS R5',
  lens: 'RF24-105mm F4 L IS USM',
};

const made = (format: 'jpeg' | 'png' | 'webp' | 'avif') =>
  sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } })
    [format]()
    .withExif(EXIF)
    .toBuffer();

const factsOf = (bytes: Uint8Array) => photoFacts(bytesSource(bytes));

/** A TIFF-based RAW file's start, as the camera writes it: IFD0 with the
 *  camera, and the EXIF directory with the date. */
const rawTiff = (little = true) =>
  tiff(
    {
      fields: [
        { tag: 0x010f, type: ASCII, values: text('NIKON CORPORATION') },
        { tag: 0x0110, type: ASCII, values: text('NIKON Z 8') },
      ],
      exif: {
        fields: [
          { tag: 0x9003, type: ASCII, values: text('2026:01:02 03:04:05') },
        ],
      },
    },
    { little },
  );

const box = (type: string, ...body: Uint8Array[]) => {
  const size = 8 + body.reduce((sum, part) => sum + part.length, 0);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(size);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, ...body]);
};

describe('when a photo was taken, and by which camera', () => {
  for (const format of ['jpeg', 'png', 'webp', 'avif'] as const) {
    test(`from a ${format.toUpperCase()}’s EXIF`, async () => {
      assert.deepEqual(await factsOf(await made(format)), R5);
    });
  }

  test('from a TIFF-based RAW file, in either byte order, with the marks Olympus and Panasonic use', async () => {
    const nikon = {
      taken: '2026-01-02T03:04:05',
      make: 'NIKON CORPORATION',
      model: 'NIKON Z 8',
      lens: null,
    };
    assert.deepEqual(await factsOf(rawTiff()), nikon);
    assert.deepEqual(await factsOf(rawTiff(false)), nikon);
    const orf = Buffer.from(rawTiff());
    orf.write('RO', 2, 'latin1');
    assert.deepEqual(await factsOf(orf), nikon);
    const rw2 = Buffer.from(rawTiff());
    rw2[2] = 0x55;
    rw2[3] = 0;
    assert.deepEqual(await factsOf(rw2), nikon);
  });

  test('from a CR3’s own blocks', async () => {
    const cmt1 = tiff({
      fields: [
        { tag: 0x010f, type: ASCII, values: text('Canon') },
        { tag: 0x0110, type: ASCII, values: text('Canon EOS R5') },
      ],
    });
    // The second block is the EXIF directory itself.
    const cmt2 = tiff({
      fields: [
        { tag: 0x9003, type: ASCII, values: text('2026:12:12 09:30:05') },
        { tag: 0xa434, type: ASCII, values: text('RF24-105mm F4 L IS USM') },
      ],
    });
    const uuid = Buffer.from('85c0b687820f11e08111f4ce462b6a48', 'hex');
    const file = Buffer.concat([
      box('ftyp', Buffer.from('crx \x00\x00\x00\x01crx isom', 'latin1')),
      box('moov', box('uuid', uuid, box('CMT1', cmt1), box('CMT2', cmt2))),
    ]);
    assert.deepEqual(await factsOf(file), R5);
  });

  test('from the JPEG a RAF carries', async () => {
    const jpeg = await made('jpeg');
    const head = Buffer.alloc(160);
    head.write('FUJIFILMCCD-RAW 0201FF383501', 0, 'latin1');
    head.writeUInt32BE(160, 84);
    head.writeUInt32BE(jpeg.length, 88);
    assert.deepEqual(await factsOf(Buffer.concat([head, jpeg])), R5);
  });

  test('none from a photo without EXIF, or a file that isn’t a photo', async () => {
    const plain = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#fff' },
    })
      .jpeg()
      .toBuffer();
    assert.equal(await factsOf(plain), null);
    assert.equal(
      await factsOf(Buffer.from('Just some notes, not a photo.')),
      null,
    );
    assert.equal(await factsOf(new Uint8Array()), null);
  });

  test('a crafted file gets none, never a read outside it or a long loop', async () => {
    const jpeg = Buffer.from(await made('jpeg'));
    for (let cut = 0; cut < jpeg.length; cut += 7) {
      const facts = await factsOf(jpeg.subarray(0, cut));
      assert.ok(
        facts === null || typeof facts.make === 'string' || facts.make === null,
      );
    }
    // An EXIF segment that says it is longer than the file.
    const lying = Buffer.from(jpeg);
    lying.writeUInt16BE(0xfff0, 4);
    assert.equal(await factsOf(lying), null);
    // Boxes that say they are bigger than the file, or of no size.
    const boxes = Buffer.concat([
      box('ftyp', Buffer.from('heic\0\0\0\0', 'latin1')),
      Buffer.from([0, 0, 0xff, 0xff, ...Buffer.from('meta')]),
    ]);
    assert.equal(await factsOf(boxes), null);
    // Reads are counted: a file of endless padding is given up on.
    let reads = 0;
    const padding = new Uint8Array(4 * 1024 * 1024).fill(0xff);
    padding[1] = 0xd8;
    const source = bytesSource(padding);
    await photoFacts({
      size: source.size,
      read: (at, length) => {
        reads++;
        return source.read(at, length);
      },
    });
    assert.ok(reads <= 300, String(reads));
  });

  test('a date is the camera’s clock as it read, and only a real one', () => {
    assert.equal(takenOf('2026:12:12 23:59:59'), '2026-12-12T23:59:59');
    for (const bad of [
      '0000:00:00 00:00:00',
      '2026:02:30 10:00:00',
      '2026:12:12 24:00:00',
      '    :  :     :  :  ',
      null,
    ]) {
      assert.equal(takenOf(bad), null, String(bad));
    }
  });
});

const SETTINGS: RenameSettings = {
  mode: 'format',
  find: '',
  replaceWith: '',
  matchCase: false,
  addText: '',
  addWhere: 'after',
  format: 'taken',
  customFormat: 'Trip ',
  formatWhere: 'after',
  startAt: 1,
  case: 'unchanged',
  includeExtension: false,
};

const photo = (more: Partial<RenameFile>): RenameFile => ({
  id: '1',
  folder: 'f',
  name: 'IMG_0001.JPG',
  created: Date.UTC(2026, 0, 1, 8),
  ...more,
});

describe('Batch Rename by date taken and by camera', () => {
  const options = { locale: 'en-GB', timeZone: 'Pacific/Auckland' };

  test('the date taken is the camera’s, whatever this Mac’s time zone', () => {
    const taken = Date.UTC(2026, 11, 12, 9, 30, 5);
    assert.equal(
      newName(photo({ taken }), 0, 1, SETTINGS, options),
      'Trip 12-12-2026, 09.30.05.JPG',
    );
  });

  test('without one, the file’s date, and the row says so', () => {
    const rows = planRenames(
      [
        photo({ taken: null }),
        photo({ id: '2', name: 'DSC_0001.NEF', taken: null, rawUnread: true }),
      ],
      SETTINGS,
      undefined,
      options,
    );
    assert.equal(rows[0].newName, 'Trip 01-01-2026, 21.00.00.JPG');
    assert.equal(rows[0].note, 'file-date');
    assert.equal(rows[1].note, 'raw-date');
    assert.equal(
      noteWords('raw-date'),
      'Uses the file’s date: the Media toolkit can read when this was taken',
    );
    // Other formats say nothing of it.
    const dated = planRenames([photo({ taken: null })], {
      ...SETTINGS,
      format: 'date',
    });
    assert.equal(dated[0].note, undefined);
  });

  test('the camera, then a number, made fit for a name', () => {
    const settings = {
      ...SETTINGS,
      format: 'camera' as const,
      customFormat: '',
    };
    const rows = planRenames(
      [
        photo({ camera: 'Canon EOS R5' }),
        photo({ id: '2', name: 'b.JPG', camera: 'Maker: A/B' }),
        photo({ id: '3', name: 'notes.txt', camera: null }),
      ],
      settings,
    );
    assert.deepEqual(
      rows.map((row) => row.newName),
      ['Canon EOS R5 1.JPG', 'Maker- A-B 2.JPG', 'notes.txt'],
    );
    assert.equal(rows[2].problem, 'no-camera');
    assert.equal(problemWords('no-camera'), 'Has no camera details');
    assert.equal(cameraForName(' / '), '-');
    const lens = planRenames([photo({ lens: 'RF 50mm' }), photo({ id: '2' })], {
      ...settings,
      format: 'lens',
    });
    assert.equal(lens[0].newName, 'RF 50mm 1.JPG');
    assert.equal(lens[1].problem, 'no-lens');
  });

  test('sorted by date taken: photos first, the rest by their own date', () => {
    const files = [
      photo({ id: 'a', taken: null, created: 1 }),
      photo({ id: 'b', taken: 300 }),
      photo({ id: 'c', taken: 200 }),
      photo({ id: 'd', taken: null, created: 0 }),
    ];
    assert.deepEqual(
      orderFiles(files, 'taken').map((file) => file.id),
      ['c', 'b', 'd', 'a'],
    );
  });
});

describe('what the rename list is told of a photo', () => {
  let dir: string;
  before(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'photo-facts-')));
    await writeFile(path.join(dir, 'IMG_0001.JPG'), await made('jpeg'));
    await writeFile(path.join(dir, 'DSC_0001.NEF'), 'not readable here');
    await writeFile(path.join(dir, 'notes.txt'), 'notes');
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const files = () =>
    ['IMG_0001.JPG', 'DSC_0001.NEF', 'notes.txt'].map((name) =>
      path.join(dir, name),
    );

  test('without the camera RAW reader: the EXIF reader’s, and a RAW file said to need it', async () => {
    const absent = new RawReader({ program: () => null });
    const [jpeg, nef, notes] = (await renameInfo(files(), { reader: absent }))
      .files;
    assert.equal(jpeg?.taken, Date.UTC(2026, 11, 12, 9, 30, 5));
    assert.equal(jpeg?.camera, 'Canon EOS R5');
    assert.equal(jpeg?.lens, 'RF24-105mm F4 L IS USM');
    assert.equal(nef?.taken, null);
    assert.equal(nef?.rawUnread, true);
    assert.equal(notes?.taken, null);
    assert.equal(notes?.rawUnread, undefined);
  });

  test('where the reader isn’t offered, nothing says it would help', async () => {
    const [, nef] = (await renameInfo(files(), { reader: null })).files;
    assert.equal(nef?.taken, null);
    assert.equal(nef?.rawUnread, undefined);
  });

  test('with it: asked only of the RAW file nothing else could read', async () => {
    const asked: string[][] = [];
    const fake = (async (_file, args, opts) => {
      asked.push(args);
      opts?.onStdout?.(
        JSON.stringify({
          make: 'NIKON CORPORATION',
          model: 'NIKON Z 8',
          lens: null,
          iso: null,
          shutter: null,
          aperture: null,
          focalLength: null,
          takenAt: '2026-01-02T03:04:05',
          gps: null,
          width: null,
          height: null,
          orientation: null,
          previews: [],
          decodable: true,
          decoder: null,
        }),
      );
      return { code: 0, killed: false, timedOut: false, stderrTail: [] };
    }) as typeof run;
    const reader = new RawReader({
      program: () => '/fake/offlane-raw',
      run: fake,
    });
    const [jpeg, nef] = (await renameInfo(files(), { reader })).files;
    assert.deepEqual(asked, [['identify', path.join(dir, 'DSC_0001.NEF')]]);
    assert.equal(jpeg?.camera, 'Canon EOS R5');
    assert.equal(nef?.taken, Date.UTC(2026, 0, 2, 3, 4, 5));
    assert.equal(nef?.camera, 'NIKON Z 8');
    assert.equal(nef?.rawUnread, undefined);
  });
});
