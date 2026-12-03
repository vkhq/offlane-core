// SPDX-License-Identifier: GPL-3.0-or-later
// What BiRefNet Lite, the downloaded model Remove Background can run on, is
// given and what is made of its answer. The picture is stretched to the
// model's square, its colours scaled and normalised as the model's own
// preprocessor file says, and laid out a colour plane at a time as 32-bit
// floats. Its answer is one plane of raw scores, one a pixel, which become
// a mask of how surely each pixel is part of what is in front. Pure, so
// tests check each step: no Electron, Node or React imports.

/** How the model's input is made, from its preprocessor file. */
export type ModelInput = {
  /** The square the picture is stretched to, in pixels. */
  width: number;
  height: number;
  /** Each colour's value is multiplied by `rescale`, then has `mean`
   *  taken from it and is divided by `std`, red, green, blue. */
  rescale: number;
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
};

/** The largest side a model's square may have: four times the 1,024 the
 *  model is made for, so a file that asks for more is refused rather than
 *  filling memory. */
const LARGEST_SIDE = 4096;

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function three(
  value: unknown,
  positive: boolean,
): readonly [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  if (!value.every((one) => finite(one) && (!positive || one > 0))) {
    return null;
  }
  return [value[0], value[1], value[2]];
}

const side = (value: unknown): number | null =>
  Number.isInteger(value) &&
  (value as number) >= 16 &&
  (value as number) <= LARGEST_SIDE
    ? (value as number)
    : null;

/**
 * How the model wants its input, from its preprocessor file as it is
 * published beside it (already parsed as JSON); null for one that doesn't
 * say it in a way this understands, so the model is never given a picture
 * made another way.
 */
export function readPreprocessor(config: unknown): ModelInput | null {
  if (typeof config !== 'object' || config === null) return null;
  const raw = config as Record<string, unknown>;
  // Only a picture stretched to a fixed square is understood.
  if (raw.do_resize === false) return null;
  const size = raw.size as Record<string, unknown> | undefined;
  if (typeof size !== 'object' || size === null) return null;
  const width = side(size.width);
  const height = side(size.height);
  if (width === null || height === null) return null;

  let rescale = 1;
  if (raw.do_rescale !== false) {
    if (!finite(raw.rescale_factor) || raw.rescale_factor <= 0) return null;
    rescale = raw.rescale_factor;
  }
  let mean: readonly [number, number, number] = [0, 0, 0];
  let std: readonly [number, number, number] = [1, 1, 1];
  if (raw.do_normalize !== false) {
    const givenMean = three(raw.image_mean, false);
    const givenStd = three(raw.image_std, true);
    if (!givenMean || !givenStd) return null;
    mean = givenMean;
    std = givenStd;
  }
  return { width, height, rescale, mean, std };
}

/** The input's shape as the model runner is told it: "1x3x1024x1024". */
export const inputShape = (input: ModelInput) =>
  `1x3x${input.height}x${input.width}`;

/**
 * The model's input from a picture already stretched to its square: `rgb`
 * holds `channels` bytes a pixel (the first three red, green, blue), row
 * after row. Written as 32-bit little-endian floats, all of red's plane,
 * then green's, then blue's, as the model reads them. Null if `rgb` isn't
 * a picture of the square's size.
 */
export function planarInput(
  rgb: Uint8Array,
  channels: number,
  input: ModelInput,
): Uint8Array | null {
  const pixels = input.width * input.height;
  if (!Number.isInteger(channels) || channels < 3) return null;
  if (rgb.length !== pixels * channels) return null;
  const out = new Uint8Array(pixels * 3 * 4);
  const view = new DataView(out.buffer);
  for (let colour = 0; colour < 3; colour++) {
    const scale = input.rescale / input.std[colour];
    const shift = input.mean[colour] / input.std[colour];
    const plane = colour * pixels * 4;
    for (let pixel = 0; pixel < pixels; pixel++) {
      const value = rgb[pixel * channels + colour] * scale - shift;
      view.setFloat32(plane + pixel * 4, value, true);
    }
  }
  return out;
}

/**
 * Whether what the model runner printed says its output is one plane of
 * the input's square: `{"shape":[1,1,1024,1024]}` on its last line that
 * isn't blank. Anything else means the model isn't the one expected.
 */
export function outputFits(printed: string, input: ModelInput): boolean {
  const last = printed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (!last || last.length > 1000) return false;
  let shape: unknown;
  try {
    shape = (JSON.parse(last) as { shape?: unknown }).shape;
  } catch {
    return false;
  }
  if (!Array.isArray(shape) || shape.length < 2 || shape.length > 4) {
    return false;
  }
  if (!shape.every((one) => Number.isInteger(one) && one >= 1)) return false;
  const dims = shape as number[];
  const [height, width] = dims.slice(-2);
  const others = dims.slice(0, -2).reduce((product, one) => product * one, 1);
  return height === input.height && width === input.width && others === 1;
}

/**
 * The mask, a byte a pixel (0 behind, 255 surely in front), from the
 * model's output: one 32-bit little-endian float a pixel, a raw score that
 * the logistic function turns into how sure it is. A score that isn't a
 * number counts as behind. Null if `output` isn't `pixels` floats long.
 */
export function maskFromOutput(
  output: Uint8Array,
  pixels: number,
): Uint8Array | null {
  if (!Number.isInteger(pixels) || pixels < 1) return null;
  if (output.length !== pixels * 4) return null;
  const view = new DataView(output.buffer, output.byteOffset, output.length);
  const mask = new Uint8Array(pixels);
  for (let pixel = 0; pixel < pixels; pixel++) {
    const score = view.getFloat32(pixel * 4, true);
    if (Number.isNaN(score)) continue;
    mask[pixel] = Math.round(255 / (1 + Math.exp(-score)));
  }
  return mask;
}

/** A pixel at least this sure, of 255, counts as part of the subject. */
const IN_FRONT = 128;

/** The share of the picture that must be in front for anything to be
 *  said to be found: a few stray pixels are the model's noise, not a
 *  subject. */
const LEAST_SHARE = 0.001;

/** Whether `mask` holds a subject at all: enough pixels surely in front. */
export function maskHasSubject(mask: Uint8Array): boolean {
  const needed = Math.max(1, Math.ceil(mask.length * LEAST_SHARE));
  let found = 0;
  for (const value of mask) {
    if (value >= IN_FRONT && ++found >= needed) return true;
  }
  return false;
}
