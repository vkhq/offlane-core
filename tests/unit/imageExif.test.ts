import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import sharp from 'sharp';

import { listExif, redactExif } from '../../main/images/exif';

/** A photo's EXIF as a phone writes it: camera, dates and location. */
async function phoneExif() {
  const jpeg = await sharp({
    create: { width: 8, height: 8, channels: 3, background: '#888' },
  })
    .withExif({
      IFD0: {
        Make: 'Phone Maker',
        Model: 'Phone 12',
        Software: '17.1',
        DateTime: '2024:07:01 10:00:00',
        Copyright: 'Kept',
      },
      IFD2: {
        DateTimeOriginal: '2024:07:01 10:00:00',
        LensModel: 'Back camera',
        BodySerialNumber: 'SN123',
      },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '51/1 30/1 0/1',
        GPSLongitudeRef: 'W',
        GPSLongitude: '0/1 7/1 0/1',
        GPSDateStamp: '2024:07:01',
      },
    })
    .jpeg()
    .toBuffer();
  const { exif } = await sharp(jpeg).metadata();
  assert.ok(exif);
  return new Uint8Array(exif);
}

const tags = {
  make: 0x010f,
  model: 0x0110,
  software: 0x0131,
  dateTime: 0x0132,
  copyright: 0x8298,
  gps: 0x8825,
  original: 0x9003,
  lens: 0xa434,
  serial: 0xa431,
  gpsDate: 0x001d,
  latitude: 0x0002,
};

/** Whether `needle` appears anywhere in the bytes. */
const contains = (bytes: Uint8Array, needle: string) =>
  Buffer.from(bytes).includes(Buffer.from(needle, 'latin1'));

describe('taking parts out of EXIF', () => {
  test('location only: the GPS directory goes, with its values', async () => {
    const exif = await phoneExif();
    const before = listExif(exif);
    assert.ok(before?.ifd0.includes(tags.gps));
    assert.ok(before?.gps.includes(tags.latitude));
    const after = redactExif(exif, {
      location: true,
      camera: false,
      dateTime: false,
    });
    assert.ok(after);
    const listed = listExif(after);
    assert.ok(listed);
    assert.ok(!listed.ifd0.includes(tags.gps));
    assert.deepEqual(listed.gps, []);
    assert.ok(listed.ifd0.includes(tags.make));
    assert.ok(listed.exif.includes(tags.original));
    // Nothing of the date stamp it carried is left in the bytes.
    assert.ok(contains(exif, '2024:07:01\0'));
    assert.ok(!contains(after, '2024:07:01\0'));
    assert.equal(after.length, exif.length);
  });

  test('camera details only', async () => {
    const exif = await phoneExif();
    const after = redactExif(exif, {
      location: false,
      camera: true,
      dateTime: false,
    });
    const listed = after && listExif(after);
    assert.ok(listed);
    for (const tag of [tags.make, tags.model, tags.software]) {
      assert.ok(!listed.ifd0.includes(tag), tag.toString(16));
    }
    assert.ok(!listed.exif.includes(tags.lens));
    assert.ok(!listed.exif.includes(tags.serial));
    assert.ok(!contains(after, 'Phone Maker'));
    assert.ok(!contains(after, 'SN123'));
    // The rest stays.
    assert.ok(listed.ifd0.includes(tags.copyright));
    assert.ok(listed.ifd0.includes(tags.dateTime));
    assert.ok(listed.gps.includes(tags.latitude));
  });

  test('dates only, the GPS date too', async () => {
    const exif = await phoneExif();
    const after = redactExif(exif, {
      location: false,
      camera: false,
      dateTime: true,
    });
    const listed = after && listExif(after);
    assert.ok(listed);
    assert.ok(!listed.ifd0.includes(tags.dateTime));
    assert.ok(!listed.exif.includes(tags.original));
    assert.ok(!listed.gps.includes(tags.gpsDate));
    assert.ok(listed.gps.includes(tags.latitude));
    assert.ok(!contains(after, '2024:07:01'));
    assert.ok(listed.ifd0.includes(tags.make));
  });

  test('the thumbnail always goes', () => {
    // II, 42, IFD0 at 8 with one entry and IFD1 after it, whose two
    // entries point at 4 bytes of "thumbnail".
    const tiff = new Uint8Array(64);
    const view = new DataView(tiff.buffer);
    tiff.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
    view.setUint16(8, 1, true);
    view.setUint16(10, 0x8298, true); // Copyright
    view.setUint16(12, 2, true); // ASCII
    view.setUint32(14, 2, true);
    tiff.set([0x41, 0], 18); // "A"
    view.setUint32(22, 26, true); // IFD1
    view.setUint16(26, 2, true);
    view.setUint16(28, 0x0201, true);
    view.setUint16(30, 4, true);
    view.setUint32(32, 1, true);
    view.setUint32(36, 56, true);
    view.setUint16(40, 0x0202, true);
    view.setUint16(42, 4, true);
    view.setUint32(44, 1, true);
    view.setUint32(48, 4, true);
    tiff.set([0xde, 0xad, 0xbe, 0xef], 56);
    assert.equal(listExif(tiff)?.thumbnail, true);
    const after = redactExif(tiff, {
      location: true,
      camera: false,
      dateTime: false,
    });
    assert.ok(after);
    assert.equal(listExif(after)?.thumbnail, false);
    assert.deepEqual([...after.subarray(56, 60)], [0, 0, 0, 0]);
    assert.deepEqual(listExif(after)?.ifd0, [0x8298]);
  });

  test('crafted EXIF is refused, never read outside its bytes', () => {
    const drop = { location: true, camera: true, dateTime: true };
    // Not EXIF at all.
    assert.equal(redactExif(new Uint8Array([1, 2, 3]), drop), null);
    // IFD0 past the end.
    assert.equal(
      redactExif(new Uint8Array([0x49, 0x49, 42, 0, 0xff, 0xff, 0, 0]), drop),
      null,
    );
    // A value pointed outside the bytes.
    const outside = new Uint8Array(30);
    const view = new DataView(outside.buffer);
    outside.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
    view.setUint16(8, 1, true);
    view.setUint16(10, 0x010f, true);
    view.setUint16(12, 2, true);
    view.setUint32(14, 100, true);
    view.setUint32(18, 0xfffff, true);
    assert.equal(redactExif(outside, drop), null);
    assert.equal(listExif(outside), null);
    // An entry count far past what fits.
    const many = new Uint8Array(16);
    many.set([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0xff, 0xff]);
    assert.equal(redactExif(many, drop), null);
    // A directory that points at itself is read once.
    const loop = new Uint8Array(26);
    const loopView = new DataView(loop.buffer);
    loop.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
    loopView.setUint16(8, 1, true);
    loopView.setUint16(10, 0x8769, true);
    loopView.setUint16(12, 4, true);
    loopView.setUint32(14, 1, true);
    loopView.setUint32(18, 8, true);
    assert.ok(listExif(loop));
  });
});
