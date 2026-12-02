// How a page of a PDF is drawn for text recognition to read: at 300 dots an
// inch, which is what recognition reads small print well at, unless the
// page is so large that the picture would fill memory, when it is drawn
// smaller. Each picture is named by its page, so main can tell which page
// each one is without trusting the order the worker gave them in.
//
// No Electron, Node, React or engine imports, so main, the worker and the
// unit tests all load it.

/** The resolution pages are drawn at for recognition. */
export const TEXT_DPI = 300;

/** The longest side a picture for recognition may have, in pixels: an A2
 *  sheet at 300 dots an inch, far more than recognition needs to read the
 *  text on any page. */
export const MAX_TEXT_SIDE = 7_100;

/** The most pixels a picture for recognition may have: about an A3 sheet
 *  at 300 dots an inch, some 100 MB while it is being drawn. */
export const MAX_TEXT_PIXELS = 35_000_000;

/**
 * What one point of a page `width` by `height` points becomes, in pixels,
 * when it is drawn for recognition: `TEXT_DPI`, unless that would make the
 * picture longer than `MAX_TEXT_SIDE` or larger than `MAX_TEXT_PIXELS`,
 * when it is drawn smaller, keeping its shape. Null for a page with no
 * size, which can't be drawn.
 */
export function textScale(width: number, height: number): number | null {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  let scale = TEXT_DPI / 72;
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
