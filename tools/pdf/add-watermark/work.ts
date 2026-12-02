// SPDX-License-Identifier: GPL-3.0-or-later
// What Add Watermark makes of its choices: the choices as kept with the tab
// (anything else kept there read as the first choices), the watermark they
// make for a PDF of so many pages, what the main button says and why it
// can't be pressed, and what a run sends. Pure, so the page, the handler
// and the tests all load it.

import { parseRanges } from '../../../shared/pdf/ranges';
import {
  FIRST_WATERMARK,
  MAX_WATERMARK_TEXT,
  MOST_ANGLE,
  WATERMARK_SIZES,
  type Watermark,
  type WatermarkSize,
  stampWork,
  watermarkText,
  watermarkedCount,
} from '../../../shared/pdf/stamp';

/** Added to the file's name when nothing else is typed. */
export const SUFFIX = '-watermarked';

/** A file's name without ".pdf", as the saved one is named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '');

/** The name the saved file has when the field is left empty. */
export const nameFor = (name: string | undefined) =>
  `${stemOf(name ?? 'PDF')}${SUFFIX}`;

/** Said when the words are left empty. */
export const NO_WORDS = 'Type the words for the watermark first.';

/** Said when a picture is to be used but none is chosen. */
export const NO_PICTURE = 'Choose a picture for the watermark first.';

/** Said by the handler of a file that isn't a picture it can use. */
export const NOT_A_PICTURE =
  'The watermark’s file isn’t a picture Offlane can use. Choose a PNG, JPEG or HEIC.';

/** Said by the handler of a picture the image worker couldn't read. */
export const PICTURE_UNREADABLE =
  'The watermark’s picture couldn’t be read. Choose it again, or another.';

/** Said when no pages are chosen. */
export const NO_PAGES = 'Type the pages to put the watermark on.';

/** The angles offered, every 15 degrees either way. */
export const ANGLES: readonly number[] = Array.from(
  { length: (MOST_ANGLE * 2) / 15 + 1 },
  (_, i) => -MOST_ANGLE + i * 15,
);

/** The strengths offered, in percent. */
export const STRENGTHS: readonly number[] = Array.from(
  { length: 20 },
  (_, i) => (i + 1) * 5,
);

/** What the person chose, as kept with the tab. */
export interface WatermarkChoice {
  mode: 'text' | 'picture';
  /** As typed; the watermark has it on one line. */
  text: string;
  size: WatermarkSize;
  /** One of ANGLES. */
  angle: number;
  /** One of STRENGTHS. */
  strength: number;
  pages: 'all' | 'chosen';
  /** The pages typed, as "1-3, 8, last". */
  range: string;
}

export const FIRST_CHOICE: WatermarkChoice = {
  mode: 'text',
  text: FIRST_WATERMARK.text,
  size: 'medium',
  angle: FIRST_WATERMARK.angle,
  strength: Math.round(FIRST_WATERMARK.opacity * 100),
  pages: 'all',
  range: '',
};

/** The choices as kept with the tab: each one that isn't one a screen
 *  makes is the first choice instead. */
export function readChoice(kept: unknown): WatermarkChoice {
  const raw =
    typeof kept === 'object' && kept !== null && !Array.isArray(kept)
      ? (kept as Record<string, unknown>)
      : {};
  const pick = <T>(value: unknown, ok: (value: unknown) => boolean, or: T) =>
    ok(value) ? (value as T) : or;
  return {
    mode: pick(raw.mode, (v) => v === 'text' || v === 'picture', 'text'),
    text: pick(
      raw.text,
      (v) => typeof v === 'string' && v.length <= MAX_WATERMARK_TEXT,
      FIRST_CHOICE.text,
    ),
    size: pick(
      raw.size,
      (v) => typeof v === 'string' && Object.hasOwn(WATERMARK_SIZES, v),
      FIRST_CHOICE.size,
    ),
    angle: pick(
      raw.angle,
      (v) => ANGLES.includes(v as number),
      FIRST_CHOICE.angle,
    ),
    strength: pick(
      raw.strength,
      (v) => STRENGTHS.includes(v as number),
      FIRST_CHOICE.strength,
    ),
    pages: pick(raw.pages, (v) => v === 'all' || v === 'chosen', 'all'),
    range: pick(
      raw.range,
      (v) => typeof v === 'string' && v.length <= 4000,
      '',
    ),
  };
}

/**
 * The watermark the choices make for a PDF of `count` pages, with its own
 * `labels` for the pages typed; or why there isn't one, in words for the
 * person. A picture's watermark has no words: the picture goes beside it.
 */
export function watermarkOf(
  choice: WatermarkChoice,
  count: number,
  labels?: readonly string[],
): { watermark: Watermark } | { problem: string } {
  const text = choice.mode === 'text' ? watermarkText(choice.text) : '';
  if (choice.mode === 'text' && text === '') return { problem: NO_WORDS };
  let pages: number[] | null = null;
  if (choice.pages === 'chosen') {
    if (choice.range.trim() === '') return { problem: NO_PAGES };
    const read = parseRanges(choice.range, {
      count,
      ...(labels && { labels }),
    });
    if (!read.ok) return { problem: read.problem.message };
    if (read.pages.length === 0) return { problem: NO_PAGES };
    pages = [...new Set(read.pages)].sort((a, b) => a - b);
  }
  return {
    watermark: {
      kind: 'watermark',
      text,
      angle: choice.angle,
      opacity: choice.strength / 100,
      share: WATERMARK_SIZES[choice.size],
      pages,
    },
  };
}

/**
 * Why the main button is off, or '' when it can be pressed: words to type,
 * a picture to choose, or pages to type.
 */
export function saveReason(
  choice: WatermarkChoice,
  count: number,
  hasPicture: boolean,
  labels?: readonly string[],
): string {
  if (choice.mode === 'picture' && !hasPicture) return NO_PICTURE;
  const made = watermarkOf(choice, count, labels);
  return 'problem' in made ? made.problem : '';
}

const pagesWord = (n: number) => `${n} ${n === 1 ? 'Page' : 'Pages'}`;

/** The main button: "Add Watermark", or with pages to put it on, "Add
 *  Watermark to 12 Pages". */
export function mainLabel(watermark: Watermark | null, count: number | null) {
  if (!watermark || count === null) return 'Add Watermark';
  const pages = watermarkedCount(watermark, count);
  return pages > 0 ? `Add Watermark to ${pagesWord(pages)}` : 'Add Watermark';
}

/** What a save did, in words for its strip and History: "12 pages
 *  watermarked". */
export function doneWords(watermark: Watermark | null, count: number) {
  const pages = watermark ? watermarkedCount(watermark, count) : 0;
  return `${pages} ${pages === 1 ? 'page' : 'pages'} watermarked`;
}

/** The values a run is given; a picture goes beside them as a file. */
export function runValues(
  watermark: Watermark,
  name: string,
): { stamp: string; name: string } {
  return { stamp: stampWork(watermark), name: name.trim() };
}
