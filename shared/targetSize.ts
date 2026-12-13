// SPDX-License-Identifier: GPL-3.0-or-later
// What fitting a file under a size decides, apart from the encoders: the
// sizes a person picks from or types, the bit rate and picture size a
// video is made at, and the order of tries that makes a picture smaller.
// Compress Video and Compress Images both use it.
//
// Sizes here count in thousands, as Finder does: "25 MB" is 25,000,000
// bytes. A limit that counts in 1024s is bigger, so a file under the size
// is under it whichever way it is counted.
//
// No Electron, Node or React import, so the page, the handlers and the
// tests all load it.

/** The choice that aims at no size. */
export const FIT_NONE = 'None';
/** The choice that aims at the size typed beside it. */
export const FIT_TYPED = 'Other Size';

/** What Fit Under offers, in order. */
export const FIT_CHOICES = [FIT_NONE, '8 MB', '25 MB', '100 MB', FIT_TYPED];

/** The smallest and largest size a person may aim at, in bytes. */
export const MIN_FIT = 10_000;
export const MAX_FIT = 50_000_000_000;

/** A size in words, counted as Finder counts it: "24.6 MB", "380 KB". */
export function fitWords(bytes: number): string {
  if (bytes >= 1e9) return `${trimmed(bytes / 1e9)} GB`;
  if (bytes >= 1e6) return `${trimmed(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} KB`;
  return `${Math.round(bytes)} bytes`;
}

/** One place after the point under 100, none from there; never "8.0". */
const trimmed = (value: number) =>
  value >= 100 ? String(Math.round(value)) : String(+value.toFixed(1));

/** Said of a typed size that can't be read. */
export const FIT_UNREADABLE = 'Type a size such as “20 MB” or “800 KB”.';
/** Said of a typed size too small or too big to aim at. */
export const FIT_OUT_OF_RANGE = `Type a size from ${fitWords(MIN_FIT)} to ${fitWords(MAX_FIT)}.`;
/** Said when Other Size is chosen and nothing is typed. */
export const FIT_MISSING = 'Type the size to fit under.';

const UNITS: Record<string, number> = {
  b: 1,
  byte: 1,
  bytes: 1,
  k: 1e3,
  kb: 1e3,
  m: 1e6,
  mb: 1e6,
  g: 1e9,
  gb: 1e9,
};

/**
 * The size to fit under, in bytes, from the Fit Under choice and the size
 * typed beside it: null for None, a size for one of the sizes offered, and
 * the typed size for Other Size: "20 MB", "800kb", "1,5 GB" (a comma is
 * read as a point), or a bare number, read as MB. Words for the person
 * when it can't be read or is out of range. Both are untrusted.
 */
export function fitTarget(
  choice: unknown,
  typed: unknown,
): { ok: true; bytes: number | null } | { ok: false; message: string } {
  if (choice === FIT_NONE || choice === undefined || choice === '') {
    return { ok: true, bytes: null };
  }
  if (typeof choice !== 'string' || !FIT_CHOICES.includes(choice)) {
    return { ok: false, message: FIT_UNREADABLE };
  }
  const text = choice === FIT_TYPED ? typed : choice;
  const said = (typeof text === 'string' ? text : '').trim().toLowerCase();
  if (said === '') return { ok: false, message: FIT_MISSING };
  if (said.length > 40) return { ok: false, message: FIT_UNREADABLE };
  const found = /^(\d+(?:[.,]\d+)?|[.,]\d+)\s*([a-z]*)$/.exec(said);
  if (!found) return { ok: false, message: FIT_UNREADABLE };
  const unit = found[2] === '' ? 'mb' : found[2];
  if (!Object.hasOwn(UNITS, unit)) {
    return { ok: false, message: FIT_UNREADABLE };
  }
  const bytes = Math.floor(Number(found[1].replace(',', '.')) * UNITS[unit]);
  if (!Number.isFinite(bytes) || bytes < MIN_FIT || bytes > MAX_FIT) {
    return { ok: false, message: FIT_OUT_OF_RANGE };
  }
  return { ok: true, bytes };
}

/** Said of a file already under the size, which is left as it is. */
export const alreadyUnder = (target: number) =>
  `Already under ${fitWords(target)}, so it was left as it is.`;

/** Said when the size can't be met sensibly, with the smallest it could
 *  be. Nothing is made. */
export const cannotFit = (target: number, smallest: number) =>
  `Offlane can’t fit it under ${fitWords(target)} and keep it watchable. The smallest it could be is about ${fitWords(smallest)}.`;

/** Said when every try was over the size, with the smallest made. Nothing
 *  is kept. */
export const missedFit = (target: number, made: number) =>
  `Offlane couldn’t get it under ${fitWords(target)}. The smallest it made was ${fitWords(made)}, so nothing was saved.`;

/** The same for a picture, which is looked at, not watched. */
export const cannotFitPicture = (target: number, smallest: number) =>
  `Offlane can’t fit it under ${fitWords(target)}. The smallest it could be is about ${fitWords(smallest)}.`;

// Video.

/** The share of the size the bit rate is worked out for: the rest is room
 *  for the file's own index and the encoder missing its aim a little. */
export const VIDEO_MARGIN = 0.95;

/** Bits a pixel a frame at which H.264 still looks as it did; below it,
 *  the picture is made smaller rather than blurrier. */
export const GOOD_BPP = 0.05;

/** Bits a pixel a frame below which even the smallest picture looks
 *  broken: the size can't be met sensibly. */
export const FLOOR_BPP = 0.03;

/** The shorter side of the pictures a video may be made at, largest
 *  first: a picture is only ever made smaller, and never below the last. */
export const SHORT_SIDES = [2160, 1440, 1080, 720, 540, 480, 360] as const;

/** Frames a second a fitted video is made at most: more frames share the
 *  same bits, and 30 is smooth enough for anything shared this way. */
export const FIT_FPS = 30;

/** The sound's bit rates, best first, and the share of all the bits it may
 *  take before the next one down is used. */
export const AUDIO_RATES = [128_000, 96_000, 64_000] as const;
export const AUDIO_SHARE = 0.12;

/** The fewest bits a second H.264 is made at here. */
export const MIN_VIDEO_RATE = 100_000;

/** What is known of a video before it is fitted. */
export type VideoFitFacts = {
  /** Seconds, or null if unknown. */
  duration: number | null;
  /** As the picture is seen, after any rotation tag. */
  width: number;
  height: number;
  /** Frames a second, or null if unknown. */
  fps: number | null;
  hasAudio: boolean;
};

/** How a video is made to fit. */
export type VideoFit =
  | {
      ok: true;
      /** Bits a second for the picture and the sound (null: no sound). */
      video: number;
      audio: number | null;
      /** The picture's size; the same as it was unless `scaled`. */
      width: number;
      height: number;
      scaled: boolean;
      /** Frames a second to make it at, or null to keep its own. */
      fps: number | null;
    }
  | { ok: false; message: string };

/** Said of a video whose length can't be read: no bit rate can be worked
 *  out for it. */
export const UNKNOWN_LENGTH =
  'Offlane can’t tell how long this video is, so it can’t fit it under a size.';

/** An even number, as H.264 in 4:2:0 needs, never under 2. */
const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);

/** The picture's size with its shorter side made `short`, its shape kept. */
export function sizeWithShortSide(
  width: number,
  height: number,
  short: number,
): { width: number; height: number } {
  const own = Math.min(width, height);
  if (short >= own) return { width: even(width), height: even(height) };
  const scale = short / own;
  return width >= height
    ? { width: even(width * scale), height: even(short) }
    : { width: even(short), height: even(height * scale) };
}

/** The bit rate the sound gets out of `total` bits a second. */
export function audioRate(total: number): number {
  for (const rate of AUDIO_RATES) {
    if (rate <= total * AUDIO_SHARE) return rate;
  }
  return AUDIO_RATES[AUDIO_RATES.length - 1];
}

/**
 * How to make a video of these facts under `target` bytes: the bit rate
 * worked out from its length, and the picture made smaller, one step at a
 * time, once quality would fall too far at its own size. If even the
 * smallest picture would look broken, it says the smallest the file could
 * be, and nothing should be made.
 */
export function fitVideo(facts: VideoFitFacts, target: number): VideoFit {
  const { duration } = facts;
  if (!duration || !(duration > 0)) {
    return { ok: false, message: UNKNOWN_LENGTH };
  }
  const own = Math.min(facts.width, facts.height);
  const fps = facts.fps && facts.fps > FIT_FPS ? FIT_FPS : null;
  const rate = fps ?? (facts.fps && facts.fps > 0 ? facts.fps : FIT_FPS);
  const total = (target * 8 * VIDEO_MARGIN) / duration;
  const audio = facts.hasAudio ? audioRate(total) : null;
  const video = Math.floor(total - (audio ?? 0));
  const bpp = (size: { width: number; height: number }) =>
    video / (size.width * size.height * rate);

  // The video's own size first, then each smaller step under it.
  const shorts = [own, ...SHORT_SIDES.filter((side) => side < own)];
  const smallest = shorts[shorts.length - 1];
  for (const short of shorts) {
    const size = sizeWithShortSide(facts.width, facts.height, short);
    if (video >= MIN_VIDEO_RATE && bpp(size) >= GOOD_BPP) {
      return fitted(size, short < own);
    }
  }
  const last = sizeWithShortSide(facts.width, facts.height, smallest);
  if (video >= MIN_VIDEO_RATE && bpp(last) >= FLOOR_BPP) {
    return fitted(last, smallest < own);
  }
  return { ok: false, message: cannotFit(target, smallestVideo(facts)) };

  function fitted(
    size: { width: number; height: number },
    scaled: boolean,
  ): VideoFit {
    return { ok: true, video, audio, ...size, scaled, fps };
  }
}

/**
 * The smallest file a video of these facts can sensibly be made: its
 * smallest picture at the lowest quality allowed, with the least sound,
 * rounded up, as it is said as what it would take.
 */
export function smallestVideo(facts: VideoFitFacts): number {
  const duration = facts.duration ?? 0;
  const short = Math.min(
    Math.min(facts.width, facts.height),
    SHORT_SIDES[SHORT_SIDES.length - 1],
  );
  const size = sizeWithShortSide(facts.width, facts.height, short);
  const fps = Math.min(
    facts.fps && facts.fps > 0 ? facts.fps : FIT_FPS,
    FIT_FPS,
  );
  const video = Math.max(
    MIN_VIDEO_RATE,
    FLOOR_BPP * size.width * size.height * fps,
  );
  const audio = facts.hasAudio ? AUDIO_RATES[AUDIO_RATES.length - 1] : 0;
  return Math.ceil(((video + audio) * duration) / 8 / VIDEO_MARGIN);
}

/**
 * The picture's bit rate for another try, after one at `video` bits a
 * second made `made` bytes, over `target`: lowered by just the bits it was
 * over, and the margin again. Null when that is under the fewest bits a
 * second allowed, so no try is left.
 */
export function retryRate(
  video: number,
  duration: number,
  target: number,
  made: number,
): number | null {
  const over = ((made - target * VIDEO_MARGIN) * 8) / duration;
  const next = Math.floor(video - Math.max(over, video * 0.03));
  return next >= MIN_VIDEO_RATE ? next : null;
}

/** The most times a video is made while fitting it: the first, and two
 *  more smaller if the encoder missed. */
export const VIDEO_TRIES = 3;

// Pictures.

/** One try at making a picture smaller: its quality (as Compress Images'
 *  slider) and the share of its width it is made at. */
export type PictureTry = { quality: number; scale: number };

/** A try made, and the bytes it came to (the original's when it came to
 *  nothing smaller). */
export type PictureTried = PictureTry & { bytes: number };

/** The qualities tried before the picture is made smaller, best first. */
export const PICTURE_QUALITIES = [85, 75, 65, 55, 45] as const;

/** The quality a picture is made smaller at: a fair look, as a smaller
 *  picture shows its faults more. */
export const SCALED_QUALITY = 60;

/** The longest side, in pixels, a picture is never made smaller than (or
 *  its own, if smaller): under it, a photo stops being of use. */
export const MIN_LONG_SIDE = 640;

/** The most tries made at one picture. */
export const PICTURE_TRIES = 10;

/** Past this many times the size, lowering quality alone won't do, and
 *  the picture is made smaller at once. */
const QUALITY_REACH = 3;

/**
 * The next try at fitting a picture under `target` bytes, from those made
 * so far; null when none is left. Quality first, from the best down; then
 * the picture is made smaller at a fair quality, by as much as the last
 * try says it needs, and at least a fifth each time. It stops when the
 * picture stops getting smaller (it is at its smallest side).
 */
export function nextPictureTry(
  tried: readonly PictureTried[],
  target: number,
): PictureTry | null {
  const last = tried.at(-1);
  if (!last) return { quality: PICTURE_QUALITIES[0], scale: 1 };
  if (last.bytes <= target || tried.length >= PICTURE_TRIES) return null;
  if (last.scale === 1) {
    const next = PICTURE_QUALITIES.find((quality) => quality < last.quality);
    if (next !== undefined && last.bytes <= target * QUALITY_REACH) {
      return { quality: next, scale: 1 };
    }
  }
  const before = tried.at(-2);
  if (last.scale < 1 && before && before.scale < 1) {
    // Smaller asked for, but no smaller made: it is at its smallest side.
    if (last.bytes >= before.bytes * 0.97) return null;
  }
  const needed = Math.sqrt(target / last.bytes) * 0.95;
  const scale = Math.min(last.scale * 0.8, last.scale * needed);
  if (!(scale >= 0.05)) return null;
  return { quality: SCALED_QUALITY, scale: Math.round(scale * 1000) / 1000 };
}

/**
 * The width a picture `width` by `height` is made at for a try at `scale`:
 * never under the smallest side allowed (or its own, if smaller), and
 * never wider than it is.
 */
export function scaledWidth(
  width: number,
  height: number,
  scale: number,
): number {
  if (!(scale < 1)) return width;
  const long = Math.max(width, height);
  const least = Math.min(1, MIN_LONG_SIDE / long);
  return Math.max(1, Math.round(width * Math.max(scale, least)));
}
