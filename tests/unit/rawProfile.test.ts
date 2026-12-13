// SPDX-License-Identifier: GPL-3.0-or-later
// Telling a render in Display P3 from one in sRGB by its profile, and
// putting the camera's preview in its colours.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import sharp from 'sharp';

import { isDisplayP3, toDisplayP3 } from '../../src/images/raw/profile';

/** The profile sharp gives a picture it is told to save in `name`. */
const profileOf = async (name: 'p3' | 'srgb') => {
  const made = await sharp({
    create: { width: 4, height: 4, channels: 3, background: '#c52' },
  })
    .withIccProfile(name)
    .png()
    .toBuffer();
  return (await sharp(made).metadata()).icc!;
};

test('a Display P3 profile is known from an sRGB one', async () => {
  const p3 = await profileOf('p3');
  assert.equal(isDisplayP3(p3), true);
  assert.equal(isDisplayP3(await profileOf('srgb')), false);
  assert.equal(isDisplayP3(null), false);
  // Cut anywhere, or nonsense, it never throws.
  for (let size = 0; size < p3.length; size += 7) {
    isDisplayP3(p3.subarray(0, size));
  }
  assert.equal(isDisplayP3(new Uint8Array(400).fill(255)), false);
});

test('greys stay as they are, and sRGB’s red is inside P3', () => {
  const { data } = toDisplayP3({
    width: 2,
    height: 1,
    data: new Float32Array([0.5, 0.5, 0.5, 1, 0, 0]),
  });
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(data[c] - 0.5) < 1e-3);
  // As macOS gives it: 234, 51, 35.
  for (const [c, wanted] of [0.9175, 0.2003, 0.1386].entries()) {
    assert.ok(Math.abs(data[3 + c] - wanted) < 1e-3, `${data[3 + c]}`);
  }
});
