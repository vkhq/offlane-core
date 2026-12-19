// What an image tool makes of one picture: the format it writes, whether
// its animation and transparency survive, how it is encoded, and what the
// person is told about what couldn't be kept. Decided here, from what the
// file is, so that every choice is tested without decoding anything.
//
// No Electron, sharp or Node import: tests and both processes load it.
import { scaledWidth } from '../../shared/targetSize';
import type { ExifDrop } from './exif';
import {
  type ImageFormat,
  holdsAlpha,
  holdsAnimation,
  holdsExif,
  nameOf,
  sameFormatOut,
} from './formats';

/** A message meant for the person, passed on as it is: a sentence, never a
 *  path or a stack. */
export class ImageError extends Error {}

/** Said of a picture that can't be decoded as a whole. */
export const damaged = 'This image is damaged or incomplete.';

/** Said of a picture over `maxPixels`. */
export const tooLarge =
  'This image is too large to open: over 268 million pixels.';

/** One image tool's work on one picture, with its checked choices. */
export type ImageOp =
  | { kind: 'convert'; format: ImageFormat }
  | { kind: 'resize'; width: number }
  /** `scale`, under 1, also makes it narrower: a share of its width,
   *  never under the smallest side fitting a size allows. */
  | { kind: 'compress'; quality: number; scale?: number }
  | { kind: 'rotate'; turn: 0 | 90 | 180 | 270; flip: boolean }
  | { kind: 'strip'; drop: ExifDrop }
  /** White put behind its transparent parts, as a PNG to read text in:
   *  text drawn on nothing is read as on black, and found by nobody. A
   *  picture with no transparency gives nothing, and is read as it is. */
  | { kind: 'flatten' };

/** What is known of the picture before any work on it. */
export type ImageFacts = {
  format: ImageFormat;
  /** As it is seen: after its orientation tag. */
  width: number;
  height: number;
  /** Frames; 1 for a still picture. */
  pages: number;
  hasAlpha: boolean;
  /** Whether it carries EXIF (camera details, dates, location). */
  hasExif: boolean;
};

/** How a format is encoded: sharp's options for it, or the quality the
 *  operating system's HEIC encoder is given. */
export type Encoding =
  | {
      format: 'jpeg';
      options: {
        quality: number;
        mozjpeg: boolean;
        /** Colour at every pixel, rather than at one in four. */
        chromaSubsampling?: '4:4:4';
      };
    }
  | {
      format: 'png';
      options: {
        compressionLevel: number;
        effort?: number;
        palette?: boolean;
        quality?: number;
      };
    }
  | {
      format: 'webp';
      options: { quality: number; effort: number; smartSubsample?: boolean };
    }
  | { format: 'avif'; options: { quality: number; effort: number } }
  | { format: 'gif'; options: { colours?: number; effort: number } }
  | {
      format: 'tiff';
      options: { compression: 'deflate'; predictor: 'horizontal' };
    }
  | { format: 'heic'; quality: number };

/** Which metadata the result keeps. The colour profile always stays. */
export type Keep = 'all' | 'none' | { redact: ExifDrop };

export type ImagePlan =
  /** The picture is right as it is: its own bytes are the result. */
  | { copy: true; notes: string[] }
  | {
      copy: false;
      /** The format written. */
      out: ImageFormat;
      /** Keep 16 bits a channel, rather than 8. */
      deep: boolean;
      /** Keep every frame, rather than only the first. */
      animated: boolean;
      /** Put white behind transparent parts. */
      flatten: boolean;
      /** Make it this wide (never wider than it is). */
      width?: number;
      /** Then turn it, clockwise, and mirror it left to right. */
      turn: 0 | 90 | 180 | 270;
      flip: boolean;
      keep: Keep;
      /** Ways to encode it; the smallest result is kept. */
      encodings: Encoding[];
      /** Only keep a result smaller than the original. */
      mustShrink: boolean;
      notes: string[];
    };

/** The most frames Offlane works on in one picture. */
export const maxFrames = 1000;

/** The most pixels a picture may have, frames together: about a 16,000 by
 *  16,000 picture, as sharp's own limit. */
export const maxPixels = 268_402_689;

/** How each format is written when the picture should look as it did.
 *  `palette: false` is said of a PNG because sharp otherwise cuts it to 256
 *  colours as soon as it is given an `effort`. */
export function faithful(format: ImageFormat): Encoding {
  switch (format) {
    case 'jpeg':
      return { format, options: { quality: 92, mozjpeg: false } };
    case 'png':
      return { format, options: { compressionLevel: 9, palette: false } };
    case 'webp':
      return { format, options: { quality: 90, effort: 4 } };
    case 'avif':
      return { format, options: { quality: 70, effort: 4 } };
    case 'gif':
      return { format, options: { effort: 7 } };
    case 'tiff':
      return {
        format,
        options: { compression: 'deflate', predictor: 'horizontal' },
      };
    case 'heic':
      return { format, quality: 90 };
    case 'bmp':
      throw new ImageError('Offlane can’t make BMP files.');
    case 'raw':
      throw new ImageError('Offlane can’t make camera RAW files.');
  }
}

/**
 * How a camera RAW file's picture is written: a new picture with more in it
 * than a photo from a phone, so more of it is kept. JPEG keeps colour at
 * every pixel rather than one in four, and PNG and TIFF, which lose nothing,
 * keep all 16 bits a channel (see `deep` in ImagePlan).
 */
export function finest(format: ImageFormat): Encoding {
  switch (format) {
    case 'jpeg':
      return {
        format,
        options: { quality: 95, chromaSubsampling: '4:4:4', mozjpeg: true },
      };
    case 'png':
      // At 16 bits the last levels take five times as long to save 1%.
      return { format, options: { compressionLevel: 6, palette: false } };
    case 'webp':
      return {
        format,
        options: { quality: 95, effort: 4, smartSubsample: true },
      };
    case 'avif':
      // Nearer the picture than 70 at effort 4, and in a quarter the time.
      return { format, options: { quality: 85, effort: 2 } };
    default:
      return faithful(format);
  }
}

/** Formats that keep more than 8 bits a channel: all 16, or the 10 macOS
 *  puts in a HEIC when it is given more than 8. */
const holdsDeep = (format: ImageFormat) =>
  format === 'png' || format === 'tiff' || format === 'heic';

const clamp = (value: number, low: number, high: number) =>
  Math.min(high, Math.max(low, Math.round(value)));

/**
 * The encodings Compress Images tries for `format`, from its Quality
 * slider (0–100; 80, the default, is the balanced setting). JPEG and WebP
 * use the slider as it is; AVIF and HEIC are on scales of their own, so 80
 * becomes 50 and 70; PNG tries a palette at that quality and a lossless
 * file, and keeps the smaller; GIF keeps fewer colours the lower it is.
 */
export function compressEncodings(
  format: ImageFormat,
  quality: number,
): Encoding[] {
  const q = clamp(quality, 1, 100);
  switch (format) {
    case 'jpeg':
      return [{ format, options: { quality: q, mozjpeg: true } }];
    case 'png':
      return [
        {
          format,
          options: {
            compressionLevel: 9,
            effort: 10,
            palette: true,
            quality: q,
          },
        },
        {
          format,
          options: { compressionLevel: 9, effort: 10, palette: false },
        },
      ];
    case 'webp':
      return [{ format, options: { quality: q, effort: 5 } }];
    case 'avif':
      return [
        { format, options: { quality: clamp(q - 30, 1, 100), effort: 4 } },
      ];
    case 'gif':
      return [
        {
          format,
          options: {
            colours: q >= 90 ? 256 : q >= 70 ? 128 : q >= 40 ? 64 : 32,
            effort: 7,
          },
        },
      ];
    case 'tiff':
      return [faithful('tiff')];
    case 'heic':
      return [{ format, quality: clamp(q - 10, 1, 100) }];
    case 'bmp':
      throw new ImageError(
        'BMP files can’t be made smaller. Convert Images can turn this into a PNG or JPEG.',
      );
    case 'raw':
      throw new ImageError('Offlane can’t make camera RAW files.');
  }
}

/** The notes on what `out` can't hold of the picture. */
function lost(
  facts: ImageFacts,
  out: ImageFormat,
  { keepsExif }: { keepsExif: boolean },
): string[] {
  const name = nameOf[out];
  return [
    facts.pages > 1 &&
      !holdsAnimation(out) &&
      `Only the first frame was kept, as ${name} files don’t move.`,
    facts.hasAlpha &&
      !holdsAlpha(out) &&
      `${name} has no transparency, so the transparent parts are white.`,
    keepsExif &&
      facts.hasExif &&
      !holdsExif(out) &&
      `${name} files made here don’t keep the camera details and dates.`,
  ].filter((note): note is string => Boolean(note));
}

/** A note for a BMP or camera RAW file saved as another format. */
const savedAs = (facts: ImageFacts, out: ImageFormat) =>
  facts.format !== out
    ? [
        `Saved as ${nameOf[out]}, as Offlane can’t make ${nameOf[facts.format]} files.`,
      ]
    : [];

/** Remove Metadata's note for a camera RAW file, which is never written:
 *  what it saves is a new picture. */
export const RAW_CLEAN_COPY = 'RAW files aren’t changed. This is a clean copy.';

/** What a tool makes of a picture with these facts. Throws a sentence a
 *  person can act on when it can't be done at all. */
export function planImage(op: ImageOp, facts: ImageFacts): ImagePlan {
  if (facts.pages > maxFrames) {
    throw new ImageError(
      `This animation has too many frames to work on (over ${maxFrames.toLocaleString('en-GB')}).`,
    );
  }
  const base = {
    copy: false as const,
    deep: false,
    flatten: false,
    turn: 0 as const,
    flip: false,
    keep: 'all' as Keep,
    mustShrink: false,
  };
  const write = facts.format === 'raw' ? finest : faithful;
  switch (op.kind) {
    case 'convert': {
      if (op.format === facts.format) {
        return {
          copy: true,
          notes: [
            `It’s already ${article(nameOf[op.format])}, so it was kept as it is.`,
          ],
        };
      }
      const out = op.format;
      return {
        ...base,
        out,
        deep: facts.format === 'raw' && holdsDeep(out),
        animated: facts.pages > 1 && holdsAnimation(out),
        flatten: facts.hasAlpha && !holdsAlpha(out),
        encodings: [
          facts.format === 'raw'
            ? finest(out)
            : out === 'jpeg'
              ? { format: 'jpeg', options: { quality: 90, mozjpeg: true } }
              : out === 'heic'
                ? { format: 'heic', quality: 85 }
                : faithful(out),
        ],
        notes: lost(facts, out, { keepsExif: true }),
      };
    }
    case 'resize': {
      if (!(op.width > 0)) throw new ImageError('Choose a width to resize to.');
      const wide = facts.width.toLocaleString('en-GB');
      const narrow = facts.width <= op.width;
      // A RAW file is never kept as it is: one no wider is saved as a
      // JPEG at its own size.
      if (narrow && facts.format !== 'raw') {
        return {
          copy: true,
          notes: [
            `Already ${wide} px wide, so it was kept as it is, not enlarged.`,
          ],
        };
      }
      const out = sameFormatOut(facts.format);
      return {
        ...base,
        out,
        animated: facts.pages > 1 && holdsAnimation(out),
        flatten: facts.hasAlpha && !holdsAlpha(out),
        ...(!narrow && { width: op.width }),
        encodings: [write(out)],
        notes: [
          ...savedAs(facts, out),
          ...(narrow
            ? [`Already ${wide} px wide, so it wasn’t enlarged.`]
            : []),
          ...lost(facts, out, { keepsExif: true }),
        ],
      };
    }
    case 'compress': {
      // A RAW file is compressed into a JPEG at the quality chosen; a BMP
      // is refused, in words, by compressEncodings.
      const out = facts.format === 'raw' ? 'jpeg' : facts.format;
      const width =
        op.scale !== undefined
          ? scaledWidth(facts.width, facts.height, op.scale)
          : facts.width;
      return {
        ...base,
        out,
        animated: facts.pages > 1 && holdsAnimation(out),
        ...(width < facts.width && { width }),
        encodings: compressEncodings(out, op.quality),
        mustShrink: true,
        notes: [
          ...savedAs(facts, out),
          ...lost(facts, out, { keepsExif: true }),
        ],
      };
    }
    case 'rotate': {
      if (op.turn === 0 && !op.flip) {
        throw new ImageError(
          'Nothing to change: choose a rotation or turn on Flip Horizontally.',
        );
      }
      const out = sameFormatOut(facts.format);
      return {
        ...base,
        out,
        animated: facts.pages > 1 && holdsAnimation(out),
        flatten: facts.hasAlpha && !holdsAlpha(out),
        turn: op.turn,
        flip: op.flip,
        encodings: [write(out)],
        notes: [
          ...savedAs(facts, out),
          ...lost(facts, out, { keepsExif: true }),
        ],
      };
    }
    case 'strip': {
      const { drop } = op;
      if (!drop.location && !drop.camera && !drop.dateTime) {
        throw new ImageError(
          'Nothing to remove: turn on Location, Camera Details or Date & Time.',
        );
      }
      const out = sameFormatOut(facts.format);
      const all = drop.location && drop.camera && drop.dateTime;
      return {
        ...base,
        out,
        animated: facts.pages > 1 && holdsAnimation(out),
        flatten: facts.hasAlpha && !holdsAlpha(out),
        // Only a still picture's EXIF is taken apart; an animation's goes.
        keep:
          all || !facts.hasExif || facts.pages > 1 ? 'none' : { redact: drop },
        encodings: [write(out)],
        notes: [
          ...(facts.format === 'raw' ? [RAW_CLEAN_COPY] : savedAs(facts, out)),
          ...lost(facts, out, { keepsExif: !all }),
          ...(!all && facts.hasExif && facts.pages > 1
            ? ['In an animation, all the other details are removed too.']
            : []),
        ],
      };
    }
    case 'flatten':
      // Only the first frame, upright, and quickly written: it is read
      // once and then deleted.
      return {
        ...base,
        out: 'png',
        animated: false,
        flatten: true,
        keep: 'none',
        encodings: [{ format: 'png', options: { compressionLevel: 1 } }],
        notes: [],
      };
  }
}

/** "a JPEG", "an AVIF". */
const article = (name: string) =>
  `${/^[AEFHILMNORSX]/.test(name) ? 'an' : 'a'} ${name}`;

/** Whether a compressed result is worth keeping: at least 1% smaller than
 *  the original, so a picture is never made worse for nothing. */
export const worthKeeping = (before: number, after: number) =>
  after > 0 && after <= before * 0.99;

/**
 * The turn to give sharp for "turn by `turn`, then mirror left to right".
 * sharp always mirrors before it turns, whatever order it is told, and a
 * picture turned and then mirrored is the same as one mirrored and then
 * turned the other way.
 */
export const sharpTurn = (turn: 0 | 90 | 180 | 270, flip: boolean) =>
  (flip ? (360 - turn) % 360 : turn) as 0 | 90 | 180 | 270;

/** What Rotate Images' choice means, in degrees clockwise. */
export function turnOf(choice: string): 0 | 90 | 180 | 270 {
  switch (choice) {
    case '90° Right':
      return 90;
    case '90° Left':
      return 270;
    case '180°':
      return 180;
    case 'None':
      return 0;
    default:
      throw new ImageError(`Offlane can’t rotate by ${choice}.`);
  }
}

/** Resize Images' Width choice ("1920 px") in pixels. */
export function widthOf(choice: string): number {
  const width = /^(\d{2,5}) px$/.exec(choice)?.[1];
  if (!width) throw new ImageError(`Offlane can’t resize to ${choice}.`);
  return Number(width);
}
