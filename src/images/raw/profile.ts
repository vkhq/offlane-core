// SPDX-License-Identifier: GPL-3.0-or-later
// Which colours a LibRaw render is in, read from its own colour profile:
// Display P3 from the reader as it is now, as macOS gives a RAW file, or
// sRGB from an older one a person still has. The camera's preview is put in
// the same ones before the two are compared (tone.ts).
//
// Pure functions: no Electron, sharp or Node import.
import type { Picture } from './tone';

/** Where a profile's red is, as its X: 0.515 in Display P3, 0.436 in sRGB. */
const P3_RED = 0.515;

/** Whether `icc` is a Display P3 profile; false for anything that can't be
 *  read. */
export function isDisplayP3(icc: Uint8Array | null): boolean {
  if (!icc || icc.length < 132) return false;
  const view = new DataView(icc.buffer, icc.byteOffset, icc.byteLength);
  const count = Math.min(view.getUint32(128), 100);
  for (let n = 0; n < count; n++) {
    const at = 132 + n * 12;
    if (at + 12 > icc.length) return false;
    // "rXYZ": its type and four empty bytes, then X as a 16.16 number.
    if (view.getUint32(at) !== 0x7258595a) continue;
    const value = view.getUint32(at + 4);
    if (value + 12 > icc.length) return false;
    return Math.abs(view.getInt32(value + 8) / 65536 - P3_RED) < 0.01;
  }
  return false;
}

const decode = (v: number) =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const encode = (v: number) =>
  v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;

/** A picture in sRGB, in Display P3: the same colours by other numbers.
 *  Both have one curve and one white, and every sRGB colour is in P3. */
export function toDisplayP3(picture: Picture): Picture {
  const data = new Float32Array(picture.data.length);
  for (let i = 0; i < data.length; i += 3) {
    const r = decode(picture.data[i]);
    const g = decode(picture.data[i + 1]);
    const b = decode(picture.data[i + 2]);
    data[i] = encode(0.822462 * r + 0.177538 * g);
    data[i + 1] = encode(0.033194 * r + 0.966806 * g);
    data[i + 2] = encode(0.017083 * r + 0.072397 * g + 0.91052 * b);
  }
  return { ...picture, data };
}
