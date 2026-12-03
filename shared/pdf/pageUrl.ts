// Where a page's picture comes from. A page never gets a PDF's bytes: it
// shows each page through a URL that names the open PDF by its id, the page,
// a width from a short fixed list and the PDF's version, and main draws the
// picture when it is asked for. The app's own scheme is pdf://; a browser
// with no app behind it is served the same pictures from a plain path.
//
// Both sides use these two functions, so what a page asks for and what main
// accepts can never drift apart. Anything that doesn't read back exactly is
// refused, as a 404, so a hostile page learns nothing from a crafted URL.
//
// No Electron, Node, React or engine imports, so the page and the unit
// tests load it.

import type { PdfId } from './types';

/** The widths, in pixels, a page's picture is drawn at. Few, so pictures
 *  are reused as a page grows and shrinks. */
export const pageWidths = [160, 320, 640, 1280, 2400] as const;
export type PageWidth = (typeof pageWidths)[number];

/** Which pictures are drawn first: those on screen, then those just off
 *  it, then the rest. */
export const pagePriorities = ['visible', 'near', 'rest'] as const;
export type PagePriority = (typeof pagePriorities)[number];

/** One page's picture, as a page asks for it. `page` counts from 0. */
export interface PagePicture {
  id: PdfId;
  page: number;
  width: PageWidth;
  version: number;
  priority: PagePriority;
}

/** Where the app serves pictures: its own scheme, which only main answers. */
export const appPageBase = 'pdf://doc/';

/** Where a page outside the app is served them from, on its own origin. */
export const plainPageBase = '/pdf/doc/';

const idPattern = /^[A-Za-z0-9_-]{16,64}$/;

/** A whole number written as it is made: no sign, no leading zero, no
 *  spaces, so each number has exactly one way of being written. */
const wholePattern = /^(?:0|[1-9][0-9]{0,8})$/;

/** The most pages a picture may be asked for in; more is refused before
 *  any document is looked at. */
const pageLimit = 100_000;

/** The most a version may be. */
const versionLimit = 999_999_999;

let currentBase: string = appPageBase;

/**
 * Serves pictures from `base` from now on: `appPageBase`, or a path on the
 * page's own origin that starts and ends with a slash, as a browser with no
 * app behind it needs. Anything else is refused, so pictures can never be
 * asked for from another site.
 */
export function setPageBase(base: string) {
  if (base !== appPageBase && !/^\/(?:[a-z0-9-]+\/)+$/.test(base))
    throw new Error('Pictures are served from the app or this page’s origin.');
  currentBase = base;
}

/** The URL of one page's picture. */
export function pageUrl(picture: PagePicture, base = currentBase): string {
  const { id, page, width, version, priority } = picture;
  return `${base}${id}/${page}.jpg?w=${width}&v=${version}&p=${priority}`;
}

/**
 * Reads a picture's URL back, as main does before drawing anything. Gives
 * null for anything `pageUrl` wouldn't have made: another base, a malformed
 * id, a page or version written any other way, a width not in the list, a
 * missing, repeated or unknown setting, or anything after them.
 */
export function readPageUrl(
  url: string,
  base = appPageBase,
): PagePicture | null {
  if (typeof url !== 'string' || url.length > 300 || !url.startsWith(base))
    return null;
  const rest = url.slice(base.length);
  const query = rest.indexOf('?');
  if (query < 0) return null;
  const [id, file, ...more] = rest.slice(0, query).split('/');
  if (more.length > 0 || !idPattern.test(id) || !file?.endsWith('.jpg'))
    return null;
  const page = whole(file.slice(0, -'.jpg'.length));
  if (page === null || page >= pageLimit) return null;

  const settings = new Map<string, string>();
  for (const pair of rest.slice(query + 1).split('&')) {
    const [key, value, extra] = pair.split('=');
    if (extra !== undefined || value === undefined || settings.has(key))
      return null;
    settings.set(key, value);
  }
  if (settings.size !== 3) return null;
  const width = whole(settings.get('w'));
  const version = whole(settings.get('v'));
  const priority = settings.get('p');
  if (!pageWidths.includes(width as PageWidth)) return null;
  if (version === null || version > versionLimit) return null;
  if (!pagePriorities.includes(priority as PagePriority)) return null;
  return {
    id,
    page,
    width: width as PageWidth,
    version,
    priority: priority as PagePriority,
  };
}

function whole(text: string | undefined): number | null {
  return text !== undefined && wholePattern.test(text) ? Number(text) : null;
}

/**
 * The width to draw a page at when it is shown `shown` CSS pixels wide on a
 * screen of `pixelRatio`: the smallest that is sharp there, or the largest
 * there is. A page too small to see gets the smallest.
 */
export function widthFor(shown: number, pixelRatio = 1): PageWidth {
  const needed = shown * (pixelRatio > 0 ? pixelRatio : 1);
  if (!Number.isFinite(needed)) return pageWidths[pageWidths.length - 1];
  return (
    pageWidths.find((width) => width >= needed) ??
    pageWidths[pageWidths.length - 1]
  );
}
