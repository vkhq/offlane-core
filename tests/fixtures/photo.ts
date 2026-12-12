// SPDX-License-Identifier: GPL-3.0-or-later
// Made-up photos for the tone match's tests: smooth colour fields, a few
// shapes and a little grain, and a camera-like look to put them through.
import {
  type Picture,
  type Tone,
  allowedCurve,
  identityTone,
  toneColour,
} from '../../src/images/raw/tone';

/** A photo-like picture: smooth colour fields, a few shapes, a little
 *  grain, from `seed`. */
export function scene(width: number, height: number, seed = 1): Picture {
  let state = seed * 2654435761;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const blobs = Array.from({ length: 6 }, () => ({
    x: random(),
    y: random(),
    r: 0.05 + 0.15 * random(),
    colour: [random(), random(), random()],
  }));
  const data = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = x / width;
      const v = y / height;
      let r = 0.1 + 0.5 * (0.5 + 0.5 * Math.sin(6 * u + 2 * v + seed));
      let g = 0.05 + 0.6 * (0.5 + 0.5 * Math.cos(4 * v - 3 * u + seed));
      let b = 0.08 + 0.4 * u * v + 0.3 * (0.5 + 0.5 * Math.sin(9 * u * v));
      for (const blob of blobs) {
        const d = Math.hypot((u - blob.x) * (width / height), v - blob.y);
        if (d < blob.r) [r, g, b] = blob.colour;
      }
      const grain = (random() - 0.5) * 0.01;
      const at = (y * width + x) * 3;
      data[at] = Math.min(1, Math.max(0, r * 0.9 + grain));
      data[at + 1] = Math.min(1, Math.max(0, g * 0.9 + grain));
      data[at + 2] = Math.min(1, Math.max(0, b * 0.9 + grain));
    }
  }
  return { width, height, data };
}

/** `picture` put through `tone`. */
export function toned(picture: Picture, tone: Tone): Picture {
  const data = new Float32Array(picture.data.length);
  const out = [0, 0, 0];
  for (let at = 0; at < data.length; at += 3) {
    toneColour(
      tone,
      picture.data[at],
      picture.data[at + 1],
      picture.data[at + 2],
      out,
    );
    data[at] = out[0];
    data[at + 1] = out[1];
    data[at + 2] = out[2];
  }
  return { ...picture, data };
}

/** `picture` in black and white, by its luma. */
export function grey(picture: Picture): Picture {
  const data = new Float32Array(picture.data.length);
  for (let at = 0; at < data.length; at += 3) {
    const y =
      0.2126 * picture.data[at] +
      0.7152 * picture.data[at + 1] +
      0.0722 * picture.data[at + 2];
    data[at] = data[at + 1] = data[at + 2] = y;
  }
  return { ...picture, data };
}

/** A camera-like look: an S-curve with a lift, and more saturation. */
export const camera: Tone = {
  knots: allowedCurve(
    identityTone().knots.map(
      (x) => 1.06 * x ** 0.85 - 0.03 + 0.07 * Math.sin(Math.PI * x),
    ),
  ),
  saturation: 1.35,
};
