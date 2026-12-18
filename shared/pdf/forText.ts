// How a page of a PDF is drawn for text recognition to read: at 300 dots an
// inch, which is what recognition reads small print well at, but never more
// than recognition needs. A scanned page is drawn at no more than twice its
// picture's own resolution, as drawing it finer adds pixels and no detail,
// and any page so large that the picture would be bigger than an A4 sheet
// at 300 dots an inch is drawn smaller. macOS's recognition was seen to
// fail on a picture four times that size, a scan of 72 dots an inch drawn
// four times over, and to take minutes over one a little larger than A4
// on its first run. Each picture is named by its page, so main can tell which
// page each one is without trusting the order the worker gave them in.
//
// No Electron, Node, React or engine imports, so main, the worker and the
// unit tests all load it.
import { type Box, looksScanned } from './text';

/** The resolution pages are drawn at for recognition. */
export const TEXT_DPI = 300;

/** The longest side a picture for recognition may have, in pixels: an A2
 *  sheet at 300 dots an inch, far more than recognition needs to read the
 *  text on any page. */
export const MAX_TEXT_SIDE = 7_100;

/** The most pixels a picture for recognition may have: an A4 sheet at 300
 *  dots an inch, some 25 MB while it is being drawn. Recognition reads such
 *  a picture in seconds; one a little larger, of a large page, was seen to
 *  take minutes on its first run after Offlane started. */
export const MAX_TEXT_PIXELS = 8_750_000;

/** How many times its own resolution a scanned page is drawn at, at most:
 *  enough to smooth the edges of letters scanned at a low resolution. */
export const SCAN_ENLARGE = 2;

/** The least resolution a scanned page is drawn at, however few pixels its
 *  picture has, so the smallest scans are still drawn large enough to read. */
export const SCAN_LEAST_DPI = 150;

/** A picture on a page: where it is, in points from the page's top left,
 *  and how many pixels wide and high it is. */
export type PagePicture = { box: Box; width: number; height: number };

/**
 * The most pixels a point of a scanned page `width` by `height` points
 * needs: `SCAN_ENLARGE` times the resolution of its finest picture, though
 * not less than `SCAN_LEAST_DPI`. Null when the page isn't a scan, as its
 * pictures don't cover it, or no picture says its size: then only the page
 * decides. The finest picture counts, not the largest, so a small sharp
 * picture on a page is never drawn coarser than its own pixels.
 */
export function scanScale(
  width: number,
  height: number,
  pictures: readonly PagePicture[],
): number | null {
  const shown = pictures.filter(
    ({ box, width: across, height: down }) =>
      box.every(Number.isFinite) &&
      box[2] > 0 &&
      box[3] > 0 &&
      Number.isFinite(across) &&
      Number.isFinite(down) &&
      across > 0 &&
      down > 0,
  );
  if (
    !looksScanned(
      shown.map((picture) => picture.box),
      width,
      height,
    )
  ) {
    return null;
  }
  // Pixels a point, from the picture's area, so a picture turned on its
  // side, whose width runs down the page, counts the same.
  let finest = 0;
  for (const { box, width: across, height: down } of shown) {
    finest = Math.max(finest, Math.sqrt((across * down) / (box[2] * box[3])));
  }
  return Math.max(SCAN_LEAST_DPI / 72, finest * SCAN_ENLARGE);
}

/**
 * What one point of a page `width` by `height` points becomes, in pixels,
 * when it is drawn for recognition: `TEXT_DPI`, or what its `pictures`
 * need if it is a scan and they need less (see `scanScale`), unless that
 * would make the picture longer than `MAX_TEXT_SIDE` or larger than
 * `MAX_TEXT_PIXELS`, when it is drawn smaller, keeping its shape. Null for
 * a page with no size, which can't be drawn.
 */
export function textScale(
  width: number,
  height: number,
  pictures: readonly PagePicture[] = [],
): number | null {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  let scale = Math.min(
    TEXT_DPI / 72,
    scanScale(width, height, pictures) ?? Infinity,
  );
  const longest = Math.max(width, height) * scale;
  if (longest > MAX_TEXT_SIDE) scale *= MAX_TEXT_SIDE / longest;
  const pixels = width * scale * height * scale;
  if (pixels > MAX_TEXT_PIXELS) scale *= Math.sqrt(MAX_TEXT_PIXELS / pixels);
  return scale;
}

/** The name of the picture of page `page` (from 0): "page-00007.png",
 *  padded so the pictures list in order. */
export const textPictureName = (page: number): string =>
  `page-${String(page + 1).padStart(5, '0')}.png`;
