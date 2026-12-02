// What PDF to Images makes of the choices on its page: the format and dots
// an inch a job is given, which pages, and what a single picture is called.
// Pure, so the page, the handler and the tests all load it.
import { partNumber } from '../../../shared/pdf/names';
import { parseRanges } from '../../../shared/pdf/ranges';

/** Each format offered, as a job names it. */
export const FORMATS = {
  PNG: 'png',
  JPEG: 'jpeg',
  WebP: 'webp',
} as const;

/** Each resolution offered, in dots an inch. */
export const RESOLUTIONS = {
  '72 dpi': 72,
  '150 dpi': 150,
  '300 dpi': 300,
} as const;

/** JPEG and WebP are saved at this quality: high enough that letters stay
 *  clean, as people save pages to read them. */
export const PICTURE_QUALITY = 90;

export type FormatName = keyof typeof FORMATS;
export type ResolutionName = keyof typeof RESOLUTIONS;

/** The job's format for the `name` chosen; null for one not offered. */
export const formatOf = (name: string) =>
  Object.hasOwn(FORMATS, name) ? FORMATS[name as FormatName] : null;

/** The dots an inch for the `name` chosen; null for one not offered. */
export const dpiOf = (name: string) =>
  Object.hasOwn(RESOLUTIONS, name) ? RESOLUTIONS[name as ResolutionName] : null;

/** Said when the pages typed name none. */
export const NO_PAGES =
  'There are no pages to save. Choose some and try again.';

/**
 * The pages (from 0, in order) `text` names in a PDF of `count` pages with
 * `labels`: every page when it is empty. Words for the person when it
 * can't be read or names none.
 */
export function choosePages(
  text: string,
  count: number,
  labels?: readonly string[],
): { ok: true; pages: number[] } | { ok: false; message: string } {
  const all = Math.max(0, Math.floor(count) || 0);
  if (String(text ?? '').trim() === '') {
    return all > 0
      ? { ok: true, pages: Array.from({ length: all }, (_, page) => page) }
      : { ok: false, message: NO_PAGES };
  }
  const read = parseRanges(text, { count: all, labels });
  if (!read.ok) return { ok: false, message: read.problem.message };
  if (read.pages.length === 0) return { ok: false, message: NO_PAGES };
  return { ok: true, pages: [...read.pages].sort((a, b) => a - b) };
}

/**
 * What is added to the PDF's name when one picture is made of page `page`
 * of `count`: its number, padded as the pictures of several pages are
 * ("-03"); nothing for a PDF of one page, whose picture is simply the
 * PDF's name.
 */
export const oneSuffix = (page: number, count: number) =>
  count > 1 ? `-${partNumber(page + 1, count)}` : '';

/** The longest side a picture may have, in pixels: a page over it at the
 *  resolution chosen is left out, as the job leaves it. */
export const LONGEST_SIDE = 12_000;

/**
 * The size in pixels of a page `width` by `height` points at `dpi`, as the
 * job makes it: each side rounded up, never less than a pixel. Null for a
 * page with no size.
 */
export function picturePixels(
  width: number,
  height: number,
  dpi: number,
): readonly [width: number, height: number] | null {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(dpi) ||
    width <= 0 ||
    height <= 0 ||
    dpi <= 0
  ) {
    return null;
  }
  const side = (points: number) =>
    Math.max(1, Math.ceil((points * dpi) / 72 - 0.001));
  return [side(width), side(height)];
}

/** About how many bytes a pixel of a page takes in each format, from pages
 *  of text with a few pictures: a guess, said as "about". */
const BYTES_PER_PIXEL: Record<'png' | 'jpeg' | 'webp', number> = {
  png: 0.6,
  jpeg: 0.15,
  webp: 0.1,
};

/** What saving `pages` (each a size in points) as pictures likely makes:
 *  how many, about how many bytes in all, and which are too big. */
export function picturesOf(
  pages: readonly (readonly [number, number])[],
  dpi: number,
  format: 'png' | 'jpeg' | 'webp',
): { count: number; bytes: number; tooBig: number[] } {
  let count = 0;
  let pixels = 0;
  const tooBig: number[] = [];
  pages.forEach(([width, height], at) => {
    const size = picturePixels(width, height, dpi);
    if (!size) return;
    if (size[0] > LONGEST_SIDE || size[1] > LONGEST_SIDE) {
      tooBig.push(at);
      return;
    }
    count += 1;
    pixels += size[0] * size[1];
  });
  return { count, bytes: Math.round(pixels * BYTES_PER_PIXEL[format]), tooBig };
}
