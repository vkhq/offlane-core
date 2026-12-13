import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type ImageFacts,
  compressEncodings,
  planImage,
  sharpTurn,
  turnOf,
  widthOf,
  worthKeeping,
} from '../../src/images/plan';

const photo: ImageFacts = {
  format: 'jpeg',
  width: 3024,
  height: 4032,
  pages: 1,
  hasAlpha: false,
  hasExif: true,
};
const screenshot: ImageFacts = {
  format: 'png',
  width: 2880,
  height: 1800,
  pages: 1,
  hasAlpha: true,
  hasExif: false,
};
const animation: ImageFacts = {
  format: 'gif',
  width: 480,
  height: 270,
  pages: 40,
  hasAlpha: true,
  hasExif: false,
};

const made = (plan: ReturnType<typeof planImage>) => {
  assert.equal(plan.copy, false);
  return plan as Extract<typeof plan, { copy: false }>;
};

describe('what Convert Images makes', () => {
  test('a photo to each format, keeping its details where it can', () => {
    for (const format of ['png', 'webp', 'avif', 'heic'] as const) {
      const plan = made(planImage({ kind: 'convert', format }, photo));
      assert.equal(plan.out, format);
      assert.equal(plan.keep, 'all');
      assert.deepEqual(plan.notes, [], format);
    }
    // TIFF as libvips writes it has no EXIF: said, not lost quietly.
    assert.deepEqual(
      made(planImage({ kind: 'convert', format: 'tiff' }, photo)).notes,
      ['TIFF files made here don’t keep the camera details and dates.'],
    );
  });

  test('transparency into JPEG: white behind it, and a note', () => {
    const plan = made(
      planImage({ kind: 'convert', format: 'jpeg' }, screenshot),
    );
    assert.ok(plan.flatten);
    assert.deepEqual(plan.notes, [
      'JPEG has no transparency, so the transparent parts are white.',
    ]);
    // Into WebP it stays.
    const webp = made(
      planImage({ kind: 'convert', format: 'webp' }, screenshot),
    );
    assert.ok(!webp.flatten);
    assert.deepEqual(webp.notes, []);
  });

  test('an animated GIF: the first frame, said; WebP keeps it moving', () => {
    const png = made(planImage({ kind: 'convert', format: 'png' }, animation));
    assert.ok(!png.animated);
    assert.deepEqual(png.notes, [
      'Only the first frame was kept, as PNG files don’t move.',
    ]);
    const jpeg = made(
      planImage({ kind: 'convert', format: 'jpeg' }, animation),
    );
    assert.equal(jpeg.notes.length, 2);
    const webp = made(
      planImage({ kind: 'convert', format: 'webp' }, animation),
    );
    assert.ok(webp.animated);
    assert.deepEqual(webp.notes, []);
  });

  test('to the format it is already in: kept as it is', () => {
    const plan = planImage({ kind: 'convert', format: 'jpeg' }, photo);
    assert.deepEqual(plan, {
      copy: true,
      notes: ['It’s already a JPEG, so it was kept as it is.'],
    });
    assert.deepEqual(
      planImage(
        { kind: 'convert', format: 'avif' },
        { ...photo, format: 'avif' },
      ).notes,
      ['It’s already an AVIF, so it was kept as it is.'],
    );
  });

  test('too many frames is refused with a sentence', () => {
    assert.throws(
      () =>
        planImage(
          { kind: 'convert', format: 'webp' },
          { ...animation, pages: 5000 },
        ),
      /too many frames to work on \(over 1,000\)/,
    );
  });
});

describe('what Resize Images makes', () => {
  test('narrower, by the width it is seen at', () => {
    const plan = made(
      planImage(
        { kind: 'resize', width: 1920 },
        { ...photo, width: 4032, height: 3024 },
      ),
    );
    assert.equal(plan.width, 1920);
    assert.equal(plan.out, 'jpeg');
    assert.equal(plan.keep, 'all');
  });

  test('never wider: kept as it is, with a note', () => {
    // A portrait phone photo is 3,024 wide as it is seen.
    assert.deepEqual(planImage({ kind: 'resize', width: 3840 }, photo), {
      copy: true,
      notes: ['Already 3,024 px wide, so it was kept as it is, not enlarged.'],
    });
    assert.equal(planImage({ kind: 'resize', width: 3024 }, photo).copy, true);
  });

  test('an animation stays one; a BMP becomes a PNG, said', () => {
    assert.ok(
      made(planImage({ kind: 'resize', width: 240 }, animation)).animated,
    );
    const bmp = made(
      planImage(
        { kind: 'resize', width: 640 },
        { ...screenshot, format: 'bmp', hasAlpha: false },
      ),
    );
    assert.equal(bmp.out, 'png');
    assert.deepEqual(bmp.notes, [
      'Saved as PNG, as Offlane can’t make BMP files.',
    ]);
  });

  test('its choices, read', () => {
    assert.equal(widthOf('1920 px'), 1920);
    assert.equal(widthOf('640 px'), 640);
    assert.throws(() => widthOf('1920'), /can’t resize to 1920/);
    assert.throws(() => widthOf('99999999 px'), /can’t resize/);
  });
});

describe('what Compress Images makes', () => {
  test('the same format, kept only if smaller', () => {
    for (const format of [
      'jpeg',
      'png',
      'webp',
      'avif',
      'gif',
      'tiff',
      'heic',
    ] as const) {
      const plan = made(
        planImage({ kind: 'compress', quality: 80 }, { ...photo, format }),
      );
      assert.equal(plan.out, format);
      assert.ok(plan.mustShrink);
    }
    assert.throws(
      () =>
        planImage(
          { kind: 'compress', quality: 80 },
          { ...photo, format: 'bmp' },
        ),
      /BMP files can’t be made smaller\. Convert Images can turn this into a PNG or JPEG\./,
    );
    // An animation stays one.
    assert.ok(
      made(planImage({ kind: 'compress', quality: 80 }, animation)).animated,
    );
  });

  test('fitting under a size: narrower, never under the smallest side', () => {
    const half = made(
      planImage({ kind: 'compress', quality: 60, scale: 0.5 }, photo),
    );
    assert.equal(half.width, 1512);
    assert.ok(half.mustShrink);
    // A portrait photo's height is its longest side: 640 px at least.
    const tiny = made(
      planImage({ kind: 'compress', quality: 60, scale: 0.01 }, photo),
    );
    assert.equal(tiny.width, 480);
    // Whole, or no share given: its own width.
    for (const op of [
      { kind: 'compress', quality: 60, scale: 1 },
      { kind: 'compress', quality: 60 },
    ] as const) {
      assert.equal(made(planImage(op, photo)).width, undefined);
    }
  });

  test('the Quality slider, per format', () => {
    // 80 is the balanced setting.
    assert.deepEqual(compressEncodings('jpeg', 80), [
      { format: 'jpeg', options: { quality: 80, mozjpeg: true } },
    ]);
    assert.deepEqual(compressEncodings('webp', 65), [
      { format: 'webp', options: { quality: 65, effort: 5 } },
    ]);
    assert.deepEqual(compressEncodings('avif', 80), [
      { format: 'avif', options: { quality: 50, effort: 4 } },
    ]);
    assert.deepEqual(compressEncodings('heic', 80), [
      { format: 'heic', quality: 70 },
    ]);
    // PNG tries a palette and lossless, and keeps the smaller.
    const png = compressEncodings('png', 80);
    assert.equal(png.length, 2);
    assert.deepEqual(
      png.map((one) => one.format === 'png' && one.options.palette),
      [true, false],
    );
    const colours = (quality: number) => {
      const [gif] = compressEncodings('gif', quality);
      return gif.format === 'gif' ? gif.options.colours : null;
    };
    assert.deepEqual(
      [colours(95), colours(80), colours(50), colours(10)],
      [256, 128, 64, 32],
    );
    // Out of range is kept in range.
    assert.deepEqual(compressEncodings('jpeg', 0), [
      { format: 'jpeg', options: { quality: 1, mozjpeg: true } },
    ]);
  });

  test('worth keeping: at least 1% smaller', () => {
    assert.ok(worthKeeping(1000, 900));
    assert.ok(worthKeeping(1000, 990));
    assert.ok(!worthKeeping(1000, 995));
    assert.ok(!worthKeeping(1000, 1200));
    assert.ok(!worthKeeping(1000, 0));
  });
});

describe('what Rotate Images and Remove Metadata make', () => {
  test('rotations, read', () => {
    assert.equal(turnOf('90° Right'), 90);
    assert.equal(turnOf('90° Left'), 270);
    assert.equal(turnOf('180°'), 180);
    assert.throws(() => turnOf('45°'), /can’t rotate by 45°/);
  });

  test('mirrored after the turn, as sharp mirrors first', () => {
    assert.equal(sharpTurn(90, false), 90);
    assert.equal(sharpTurn(90, true), 270);
    assert.equal(sharpTurn(270, true), 90);
    assert.equal(sharpTurn(180, true), 180);
    assert.equal(sharpTurn(0, true), 0);
  });

  test('turned and mirrored, in the same format', () => {
    const plan = made(
      planImage({ kind: 'rotate', turn: 90, flip: true }, photo),
    );
    assert.equal(plan.turn, 90);
    assert.ok(plan.flip);
    assert.equal(plan.out, 'jpeg');
    assert.throws(
      () => planImage({ kind: 'rotate', turn: 0, flip: false }, photo),
      /Nothing to change/,
    );
  });

  test('which metadata goes', () => {
    const all = { location: true, camera: true, dateTime: true };
    assert.equal(
      made(planImage({ kind: 'strip', drop: all }, photo)).keep,
      'none',
    );
    const some = { location: true, camera: false, dateTime: false };
    assert.deepEqual(
      made(planImage({ kind: 'strip', drop: some }, photo)).keep,
      { redact: some },
    );
    // Nothing to take apart.
    assert.equal(
      made(planImage({ kind: 'strip', drop: some }, screenshot)).keep,
      'none',
    );
    // An animation's details go together, said.
    const moving = made(
      planImage(
        { kind: 'strip', drop: some },
        { ...animation, format: 'webp', hasExif: true },
      ),
    );
    assert.equal(moving.keep, 'none');
    assert.deepEqual(moving.notes, [
      'In an animation, all the other details are removed too.',
    ]);
    assert.throws(
      () =>
        planImage(
          {
            kind: 'strip',
            drop: { location: false, camera: false, dateTime: false },
          },
          photo,
        ),
      /Nothing to remove: turn on Location, Camera Details or Date & Time\./,
    );
  });
});
