// The links on a PDF's pages, as a page is told of them, and the decisions
// made about them: which addresses may ever be opened, how a link's box is
// kept within its page, and what a link is called to a screen reader.
//
// A link either goes to a page of the same PDF, or to an address on the
// web or for email. Only `http`, `https` and `mailto` addresses are told at
// all; a link of any other kind (a script, a file, another app) is left
// out, as if it weren't there. An address is told so the person can see
// where it goes before choosing to open it; the page can't open it itself,
// and main opens only an address it reads from the PDF again.
//
// The worker reads links with the engine and hands them to the functions
// here; main checks what it answers with `checkLinks` before a page sees
// it, as a link is the file's own and may be hostile.
//
// No Electron, Node, React or engine imports, so the page and the unit tests
// load it.
import type { Box } from './jobs';
import { told } from './text';

/** A link on a page. Its box is in points on the page as it is seen, from
 *  the top left corner, as words' boxes are. */
export type PageLink =
  | {
      kind: 'page';
      box: Box;
      /** The page it goes to, from 0. */
      page: number;
      /** How far down that page it goes, in points, if it says. */
      at: number | null;
    }
  | { kind: 'web'; box: Box; address: string };

/** The most links told for one page. */
export const MAX_LINKS = 500;
/** The longest address told; a longer one is left out. */
export const MAX_ADDRESS = 2_000;
/** A link's box narrower or shorter than this, in points, once kept within
 *  its page, can't be clicked, and is left out. */
export const MIN_LINK_SIDE = 1;

/** The largest place on a page, as a page's side may be. */
const MAX_PLACE = 14_400 * 75_000;

/** What may be opened: pages on the web, and an email to write. */
const OPENED = new Set(['http:', 'https:', 'mailto:']);

/**
 * The address a link names, as it would be opened and shown, if it is one
 * that may be opened: `http`, `https` or `mailto`, with no spaces or hidden
 * characters, and no name and password before a web address's host (which
 * can make an address look as if it goes somewhere it doesn't). The host
 * is given as the browser would go to it, so letters that only look like
 * others show as what they are. Null for anything else.
 */
export function webAddress(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_ADDRESS) return null;
  const text = raw.trim();
  if (!text || told(text) !== text || /\s/u.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!OPENED.has(url.protocol)) return null;
  if (url.protocol === 'mailto:') {
    return url.pathname.length > 0 ? clipped(url.href) : null;
  }
  if (!url.hostname || url.username || url.password) return null;
  return clipped(url.href);
}

const clipped = (href: string) => (href.length <= MAX_ADDRESS ? href : null);

/** `box` kept within a page of `width` by `height`, or null when what is
 *  left is too small to click. */
export function linkBox(box: Box, width: number, height: number): Box | null {
  if (!box.every(Number.isFinite)) return null;
  const x0 = Math.max(0, Math.min(box[0], box[0] + box[2]));
  const y0 = Math.max(0, Math.min(box[1], box[1] + box[3]));
  const x1 = Math.min(width, Math.max(box[0], box[0] + box[2]));
  const y1 = Math.min(height, Math.max(box[1], box[1] + box[3]));
  if (x1 - x0 < MIN_LINK_SIDE || y1 - y0 < MIN_LINK_SIDE) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}

/** What a link is called to a screen reader, and in its tooltip. `label`
 *  is what the page it goes to is numbered as. */
export function linkHeard(link: PageLink, label?: string): string {
  if (link.kind === 'page') {
    return `Go to Page ${label ?? String(link.page + 1)}`;
  }
  return link.address.startsWith('mailto:')
    ? `Email ${link.address.slice('mailto:'.length)}`
    : `Link to ${link.address}`;
}

/** The address of a web link as the person is shown it before it opens:
 *  an email address without its `mailto:`. */
export const addressShown = (address: string): string =>
  address.startsWith('mailto:') ? address.slice('mailto:'.length) : address;

// Checks, as main makes them of what the reader answers.

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const isBox = (value: unknown): value is Box =>
  Array.isArray(value) &&
  value.length === 4 &&
  value.every(
    (n) =>
      typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= MAX_PLACE,
  ) &&
  (value[2] as number) >= 0 &&
  (value[3] as number) >= 0;

const isPageNumber = (value: unknown, pages: number): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value < pages;

/** The links of a page, from untrusted data, built afresh; null if any of
 *  them isn't one. Pages they go to are counted up to `pages`. */
export function checkLinks(raw: unknown, pages = 20_000): PageLink[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_LINKS) return null;
  const links: PageLink[] = [];
  for (const each of raw as unknown[]) {
    const link = record(each);
    if (!link || !isBox(link.box)) return null;
    const box: Box = [link.box[0], link.box[1], link.box[2], link.box[3]];
    if (link.kind === 'page') {
      const { at } = link;
      if (
        !isPageNumber(link.page, pages) ||
        !(
          at === null ||
          (typeof at === 'number' &&
            Number.isFinite(at) &&
            at >= 0 &&
            at <= MAX_PLACE)
        )
      ) {
        return null;
      }
      links.push({ kind: 'page', box, page: link.page, at });
    } else if (link.kind === 'web') {
      // The address must already be as `webAddress` gives it.
      if (webAddress(link.address) !== link.address) return null;
      links.push({ kind: 'web', box, address: link.address as string });
    } else {
      return null;
    }
  }
  return links;
}
