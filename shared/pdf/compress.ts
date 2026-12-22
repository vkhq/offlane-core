// What making a PDF smaller decides, apart from the engine: the presets a
// person picks from, which pictures are drawn again and at what size,
// whether what was made is worth keeping, how big a file is likely to be
// before it is made, and the order of tries that aims at a size.
//
// No Electron, Node, React or engine imports, so the page, main, the worker
// and the unit tests all load it.
import type { CompressPreset } from './jobs';

/** The presets a person picks from, smallest file first. */
export const COMPRESS_PRESETS = {
  smaller: { dpi: 96, quality: 60 },
  balanced: { dpi: 150, quality: 75 },
  best: { dpi: 225, quality: 85 },
} as const satisfies Record<string, CompressPreset>;

export type PresetName = keyof typeof COMPRESS_PRESETS;

/** The preset picked until the person picks another. */
export const DEFAULT_PRESET: PresetName = 'balanced';

/** Less than this share saved, and the file is as small as it gets: no new
 *  file is made, as a copy a few bytes smaller is no help to anyone. */
export const MIN_SAVING = 0.03;

/** A picture drawn again at the size it was is kept only if it is at least
 *  this share smaller, as drawing it again costs a little of its look. */
export const REDRAWN_SAVING = 0.1;

/** How many of the heaviest pictures an estimate really draws again; the
 *  rest are judged from them. */
export const ESTIMATE_SAMPLES = 6;

/** The most files made while aiming at a size. */
export const MAX_TARGET_TRIES = 4;

/** Said when a PDF can't be made enough smaller to be worth a new file. */
export const ALREADY_SMALL = 'Already as small as it gets.';

/** The same, said once of several files of a run that were all so. */
export const ALREADY_SMALL_ALL = 'Already as small as they get.';

/**
 * What one file's note says, as said of several files that all have it:
 * ALREADY_SMALL becomes ALREADY_SMALL_ALL, alone or as a sentence of its
 * own at either end of the note; anything else is as it was.
 */
export function saidOfSeveral(note: string): string {
  if (note === ALREADY_SMALL) return ALREADY_SMALL_ALL;
  if (
    note.endsWith(` ${ALREADY_SMALL}`) &&
    /[.!?]$/.test(note.slice(0, -ALREADY_SMALL.length - 1))
  ) {
    return `${note.slice(0, -ALREADY_SMALL.length)}${ALREADY_SMALL_ALL}`;
  }
  if (note.startsWith(`${ALREADY_SMALL} `)) {
    return `${ALREADY_SMALL_ALL}${note.slice(ALREADY_SMALL.length)}`;
  }
  return note;
}

/** A picture's size in pixels. */
export type Pixels = readonly [width: number, height: number];

/** How big a picture is shown at most, in points (72 to the inch), along
 *  its own width and height. */
export type Shown = readonly [width: number, height: number];

/**
 * How many dots an inch a picture has where it is shown biggest: the fewer
 * of its two directions, as that is where it would look worst. Infinite
 * for a picture with no sensible size shown, which is never made smaller.
 */
export function shownDpi(pixels: Pixels, shown: Shown): number {
  const sensible = (side: number) => Number.isFinite(side) && side > 0;
  if (!sensible(shown[0]) || !sensible(shown[1])) return Infinity;
  return Math.min((pixels[0] * 72) / shown[0], (pixels[1] * 72) / shown[1]);
}

/**
 * The size a picture is drawn again at for a preset of `dpi`: as many
 * pixels as `dpi` needs where it is shown biggest, never more than it has,
 * and never less than one. Its shape is kept. A picture not shown above
 * `dpi` keeps its size.
 */
export function redrawnSize(pixels: Pixels, shown: Shown, dpi: number): Pixels {
  const has = shownDpi(pixels, shown);
  if (!(has > dpi) || !Number.isFinite(has)) return pixels;
  const scale = dpi / has;
  return [
    Math.max(1, Math.min(pixels[0], Math.round(pixels[0] * scale))),
    Math.max(1, Math.min(pixels[1], Math.round(pixels[1] * scale))),
  ];
}

/** Whether a picture is made smaller in pixels at `size`. */
export const isSmallerSize = (pixels: Pixels, size: Pixels) =>
  size[0] < pixels[0] || size[1] < pixels[1];

/**
 * Whether a picture drawn again is kept in place of the one it was: always
 * if it has fewer bytes and fewer pixels, as it was shown above the
 * preset's dots; at the same size only if it has at least a tenth fewer
 * bytes. Never one with more bytes.
 */
export function keepsRedrawn(
  before: number,
  after: number,
  fewerPixels: boolean,
): boolean {
  if (!(after > 0) || !(after < before)) return false;
  return fewerPixels || after <= before * (1 - REDRAWN_SAVING);
}

/** What a new file is worth, against the one it was made from. */
export type Saving = 'smaller' | 'as-small';

/** Whether a file of `made` bytes from one of `original` saves enough to
 *  be kept. A bigger file is never kept. */
export function savingOf(original: number, made: number): Saving {
  if (!(original > 0) || !(made > 0)) return 'as-small';
  return made <= original * (1 - MIN_SAVING) ? 'smaller' : 'as-small';
}

/** A picture an estimate drew again: its bytes before and after (the same
 *  if it was left as it was), and its pixels after. */
export interface Sampled {
  before: number;
  after: number;
  pixels: number;
  fewerPixels: boolean;
}

/** A picture an estimate didn't draw again: its bytes now, and the pixels
 *  it would have. */
export interface Unsampled {
  before: number;
  pixels: number;
  fewerPixels: boolean;
}

/**
 * The bytes a file of `total` bytes is likely to have once its pictures are
 * drawn again: those sampled as they came out, and each of the rest from
 * the bytes a pixel cost in the sample, kept or not by the same rule as a
 * real one would be. What isn't pictures is taken to stay as it is.
 */
export function fitEstimate(
  total: number,
  sampled: readonly Sampled[],
  rest: readonly Unsampled[],
): number {
  let changedBytes = 0;
  let changedPixels = 0;
  let saved = 0;
  for (const one of sampled) {
    saved += one.before - one.after;
    if (one.after !== one.before) {
      changedBytes += one.after;
      changedPixels += one.pixels;
    }
  }
  // With nothing in the sample made smaller, the rest is taken to be as
  // they are too.
  const perPixel = changedPixels > 0 ? changedBytes / changedPixels : null;
  if (perPixel !== null) {
    for (const one of rest) {
      const after = Math.round(perPixel * one.pixels);
      if (keepsRedrawn(one.before, after, one.fewerPixels)) {
        saved += one.before - after;
      }
    }
  }
  return Math.max(0, Math.round(total - saved));
}

/** The pictures an estimate draws again: the `ESTIMATE_SAMPLES` heaviest,
 *  by their places in `bytes`, heaviest first. */
export function heaviest(bytes: readonly number[]): number[] {
  return bytes
    .map((weight, at) => ({ weight, at }))
    .sort((a, b) => b.weight - a.weight || a.at - b.at)
    .slice(0, ESTIMATE_SAMPLES)
    .map(({ at }) => at);
}

/**
 * The presets tried, in order, when the file is to be under a size: from
 * the best looking down, then less quality still, at most
 * `MAX_TARGET_TRIES`. The first that gets under the size is the one kept.
 */
export const TARGET_TRIES: readonly CompressPreset[] = [
  COMPRESS_PRESETS.best,
  COMPRESS_PRESETS.balanced,
  COMPRESS_PRESETS.smaller,
  { dpi: 72, quality: 40 },
].slice(0, MAX_TARGET_TRIES);

/** The smallest and largest size a person may aim at, in bytes. */
export const MIN_TARGET = 10 * 1024;
export const MAX_TARGET = 1536 * 1024 * 1024;

/** A size in words, as a person reads it: "4.2 MB", "380 KB". */
export function sizeWords(bytes: number): string {
  const kb = 1024;
  const mb = kb * 1024;
  if (bytes >= mb) {
    const value = bytes / mb;
    return `${value >= 100 ? Math.round(value) : value.toFixed(1)} MB`;
  }
  if (bytes >= kb) return `${Math.round(bytes / kb)} KB`;
  return `${Math.round(bytes)} bytes`;
}

/** Said when no try got under the size asked for, with the smallest one
 *  made, which is kept. */
export const missedTarget = (target: number, made: number) =>
  `Offlane couldn’t get it under ${sizeWords(target)}. The smallest it could make is ${sizeWords(made)}.`;

/** What a PDF's bytes are spent on. */
export interface PdfWeight {
  /** The whole file. */
  total: number;
  pictures: number;
  fonts: number;
  /** Everything else: text and drawing, structure, bookmarks. */
  other: number;
}

/**
 * Each part's share of the whole as a whole percentage, adding up to 100
 * (or all 0 for an empty file), so a bar of three parts always fills. The
 * rounding left over goes to the parts that lost most to it.
 */
export function weightShares(weight: PdfWeight): {
  pictures: number;
  fonts: number;
  other: number;
} {
  const parts = [weight.pictures, weight.fonts, weight.other].map((part) =>
    Math.max(0, Number.isFinite(part) ? part : 0),
  );
  const sum = parts.reduce((a, b) => a + b, 0);
  if (sum <= 0) return { pictures: 0, fonts: 0, other: 0 };
  const exact = parts.map((part) => (part / sum) * 100);
  const whole = exact.map(Math.floor);
  let left = 100 - whole.reduce((a, b) => a + b, 0);
  const byLoss = exact
    .map((value, at) => ({ loss: value - whole[at], at }))
    .sort((a, b) => b.loss - a.loss || a.at - b.at);
  for (const { at } of byLoss) {
    if (left <= 0) break;
    whole[at] += 1;
    left -= 1;
  }
  return { pictures: whole[0], fonts: whole[1], other: whole[2] };
}

/**
 * A weight from what was counted: the pictures' and fonts' bytes as found
 * in the file, and everything else as what is left of `total`. Counts that
 * come to more than the file (streams kept packed together) are scaled down
 * to fit it.
 */
export function weightOf(
  total: number,
  pictures: number,
  fonts: number,
): PdfWeight {
  const whole = Math.max(0, total);
  const counted = Math.max(0, pictures) + Math.max(0, fonts);
  if (counted <= whole) {
    return {
      total: whole,
      pictures: Math.max(0, pictures),
      fonts: Math.max(0, fonts),
      other: whole - counted,
    };
  }
  const scale = whole / counted;
  const scaledPictures = Math.round(Math.max(0, pictures) * scale);
  return {
    total: whole,
    pictures: scaledPictures,
    fonts: whole - scaledPictures,
    other: 0,
  };
}
