// SPDX-License-Identifier: GPL-3.0-or-later
// What Remove Background makes of its choices: the colour behind the
// subject, the format written, whether the picture is cut down to the
// subject, and why a choice can't be made. Also what the image worker is
// asked to do for it, the box a subject fills, and how its preview is
// fitted to the page. Pure, so the page, main, the image worker and the
// tests all load it: no Electron, Node or React imports.

/** The Background option's choices, in the menu's order. */
export const BACKGROUNDS = ['Transparent', 'White', 'Black', 'Colour…'];

/** The Format option's choices, in the menu's order. */
export const CUTOUT_FORMATS = ['PNG', 'WebP', 'JPEG'];

/** The colour a new Colour… background starts as: a clear blue. */
export const FIRST_COLOUR = '#2f6feb';

/** The formats a cut-out is written in, as the image worker names them. */
export type CutoutFormat = 'png' | 'webp' | 'jpeg';

/** A colour as red, green and blue, each 0–255. */
export type Rgb = readonly [number, number, number];

/** The extension each format is saved with. */
export const CUTOUT_EXTENSIONS: Record<CutoutFormat, string> = {
  png: 'png',
  webp: 'webp',
  jpeg: 'jpg',
};

/** The longest side of the copy a preview is made from, in pixels. */
export const PREVIEW_SIDE = 1024;

/** The most pixels along a side the image worker is asked to keep. */
export const MAX_SIDE = 16_384;

/** What the image worker is asked to do for Remove Background. */
export type CutoutOp =
  /** Make the picture a PNG the Mac's engine reads, upright and of one
   *  frame; no longer than `longest` along either side, if given. */
  | { kind: 'cutout-source'; longest: number | null }
  /** Put the subject, cut out on a transparent picture, over `background`
   *  (none keeps it transparent), cut down to the subject if `crop`, and
   *  write it as `format`. With `before`, the picture it was cut from,
   *  the two are written side by side as one PNG, for the preview. */
  | {
      kind: 'cutout';
      background: Rgb | null;
      format: CutoutFormat;
      crop: boolean;
      before: string | null;
    };

/** The values Remove Background's options hold, as a run gets them. */
export type CutoutValues = {
  background: string;
  colour: string;
  crop: boolean;
  format: string;
};

/** What a run makes, once its choices are known to work together. */
export type CutoutChoice = {
  background: Rgb | null;
  format: CutoutFormat;
  crop: boolean;
};

/** "#2f6feb" as a colour; null for anything that isn't six hex digits
 *  after a hash. */
export function parseHex(value: unknown): Rgb | null {
  if (typeof value !== 'string') return null;
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
  if (!match) return null;
  return [
    Number.parseInt(match[1], 16),
    Number.parseInt(match[2], 16),
    Number.parseInt(match[3], 16),
  ];
}

const FORMATS: Record<string, CutoutFormat> = {
  PNG: 'png',
  WebP: 'webp',
  JPEG: 'jpeg',
};

/** Said when JPEG is chosen with nothing behind the subject. */
export const JPEG_NOT_CLEAR =
  'JPEG can’t be see-through. Choose a background, or save as PNG or WebP.';

/**
 * What a run makes of these values, or why they can't be made, in words.
 * A choice that doesn't work with another is never changed for one that
 * does: the person is told, and chooses.
 */
export function cutoutChoice(
  values: CutoutValues,
): CutoutChoice | { problem: string } {
  const format = Object.hasOwn(FORMATS, values.format)
    ? FORMATS[values.format]
    : null;
  if (!format) return { problem: 'Choose PNG, WebP or JPEG under Format.' };
  let background: Rgb | null;
  switch (values.background) {
    case 'Transparent':
      background = null;
      break;
    case 'White':
      background = [255, 255, 255];
      break;
    case 'Black':
      background = [0, 0, 0];
      break;
    case 'Colour…':
      background = parseHex(values.colour);
      if (!background)
        return { problem: 'Choose a colour for the background.' };
      break;
    default:
      return { problem: 'Choose a background.' };
  }
  if (format === 'jpeg' && !background) return { problem: JPEG_NOT_CLEAR };
  return { background, format, crop: values.crop };
}

/** Why a run can't take these values, in words; null if it can. */
export function cutoutProblem(values: CutoutValues): string | null {
  const choice = cutoutChoice(values);
  return 'problem' in choice ? choice.problem : null;
}

/** Said on a picture's card when the Mac found nothing in front. */
export const noSubject = (name: string) => `No subject found in ${name}.`;

/** A box of pixels: where it starts, and its size. */
export type PixelBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

/** How opaque a pixel must be, of 255, to count as part of the subject
 *  when cutting down to it: the faint edge a mask fades out with is
 *  kept, the near-nothing around it isn't. */
const SOLID_ENOUGH = 8;

/**
 * The smallest box holding every pixel of `pixels` (rows of `channels`
 * values each, the last being alpha) that is at least a little opaque;
 * null if none is.
 */
export function subjectBox(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: number,
): PixelBox | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    channels < 1 ||
    pixels.length < width * height * channels
  ) {
    return null;
  }
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  const alpha = channels - 1;
  for (let y = 0; y < height; y++) {
    const row = y * width * channels;
    for (let x = 0; x < width; x++) {
      if (pixels[row + x * channels + alpha] < SOLID_ENOUGH) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
  }
  if (right < 0) return null;
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/**
 * The size, in CSS pixels, a picture of `width` × `height` is shown at to
 * fit `room` wide and at most `tallest` high, keeping its shape; never
 * larger than the picture's own size in pixels. Whole pixels, at least one
 * each way.
 */
export function fitPicture(
  width: number,
  height: number,
  room: number,
  tallest: number,
): [number, number] {
  if (!(width > 0) || !(height > 0) || !(room > 0) || !(tallest > 0)) {
    return [1, 1];
  }
  const scale = Math.min(room / width, tallest / height, 1);
  return [
    Math.max(1, Math.round(width * scale)),
    Math.max(1, Math.round(height * scale)),
  ];
}
