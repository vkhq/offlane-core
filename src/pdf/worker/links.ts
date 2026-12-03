// Reads the links on a page: where each is, and where it goes.
//
// A link to a page of the same PDF is told with that page, and how far
// down it, when it says. A link out of the PDF is told only if its address
// is one that may ever be opened (see shared/pdf/links.ts); any other, a
// script or a file among them, is left out, as is a link to a page the PDF
// doesn't have. Boxes are kept within the page, and those too small to
// click are left out.
//
// No Electron import.
import {
  MAX_LINKS,
  type PageLink,
  linkBox,
  webAddress,
} from '../../../shared/pdf/links';
import type { AskWork } from './context';
import type { EngineDocument } from './engine';
import { heldDocument } from './open';
import { loadPageOf } from './text';

type EnginePage = ReturnType<EngineDocument['loadPage']>;
type EngineLink = ReturnType<EnginePage['getLinks']>[number];

/** The most links looked at on one page: past it, a hostile page could
 *  hold the reader for long. */
const MAX_READ = MAX_LINKS * 4;

/** Where an inside link goes: its page, and how far down it, if it says. */
function placeOf(
  document: EngineDocument,
  link: EngineLink,
  count: number,
  tops: Map<number, { y0: number; height: number }>,
): { page: number; at: number | null } | null {
  const page = document.resolveLink(link);
  if (!Number.isInteger(page) || page < 0 || page >= count) return null;
  let at: number | null = null;
  try {
    const { y } = document.resolveLinkDestination(link);
    if (typeof y === 'number' && Number.isFinite(y)) {
      let top = tops.get(page);
      if (!top) {
        const target = document.loadPage(page);
        try {
          const [, y0, , y1] = target.getBounds();
          top = { y0, height: y1 - y0 };
        } finally {
          target.destroy();
        }
        tops.set(page, top);
      }
      const down = y - top.y0;
      if (down >= 0 && down <= top.height) at = down;
    }
  } catch {
    // Where on the page it goes is only a nicety: the page is enough.
  }
  return { page, at };
}

/** The links on page `index` of `document`, at most `MAX_LINKS`. */
export function pageLinks(document: EngineDocument, index: number): PageLink[] {
  const page = loadPageOf(document, index);
  const count = document.countPages();
  const tops = new Map<number, { y0: number; height: number }>();
  const links: PageLink[] = [];
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    let read: EngineLink[];
    try {
      read = page.getLinks();
    } catch {
      // Damaged links are as none: the page is still there to read.
      return [];
    }
    for (const link of read.slice(0, MAX_READ)) {
      if (links.length >= MAX_LINKS) break;
      try {
        const [lx0, ly0, lx1, ly1] = link.getBounds();
        const box = linkBox(
          [lx0 - x0, ly0 - y0, lx1 - lx0, ly1 - ly0],
          x1 - x0,
          y1 - y0,
        );
        if (!box) continue;
        if (link.isExternal()) {
          const address = webAddress(link.getURI());
          if (address) links.push({ kind: 'web', box, address });
        } else {
          const place = placeOf(document, link, count, tops);
          if (place) links.push({ kind: 'page', box, ...place });
        }
      } catch {
        // One link that can't be read is left out; the others are kept.
      }
    }
  } finally {
    page.destroy();
  }
  return links;
}

export const answerLinks: AskWork<'links'> = async (ask) =>
  pageLinks(await heldDocument(ask.doc), ask.page);
