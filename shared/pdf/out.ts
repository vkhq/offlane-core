// Pages taken out of a Board as a PDF of their own: dragged out of the
// window to the Finder, Mail or Messages, or copied with ⌘C to be pasted
// there or into another tab. Main makes the file; this says which pages the
// page asks for, what the file is called and what is said about it.
// No Electron, Node, React or engine imports, so the page, main and the
// unit tests all load it.
import type { Board } from './board';
import type { PdfId, Turn } from './types';

/** The most pages taken out at once: a drag can't wait long for its file. */
export const OUT_MAX_PAGES = 20;
/** The largest file taken out, in bytes: 20 MB. */
export const OUT_MAX_BYTES = 20 * 1024 * 1024;

/** How pages are taken out. */
export type OutHow = 'drag' | 'copy';

/** One page asked for, as the Board has it: from an open PDF (`doc`, its
 *  page from 0, turned by `turn` more than its own), or blank (`doc` null,
 *  `size` in points before the turn). */
export interface OutPage {
  doc: PdfId | null;
  page: number;
  turn: Turn;
  size: [number, number];
}

/** How taking pages out went: a drag began; the button was let go before
 *  the file was ready, so nothing was dragged; or the file was copied. */
export type PagesOut = 'started' | 'let-go' | 'copied';

/** Said when more pages are asked for than can be taken out at once. */
export const TOO_MANY_OUT = `Up to ${OUT_MAX_PAGES} pages can be dragged or copied out at once. Save more with the tool instead.`;
/** Said when the pages make a file too large to take out. */
export const TOO_BIG_OUT =
  'These pages make a PDF over 20 MB, too large to drag or copy out. Save them with the tool instead.';

/** Whether any of these pages is from a PDF: blank pages alone have
 *  nothing on them to take out. */
export const anyFromPdf = (pages: readonly OutPage[]) =>
  pages.some(({ doc }) => doc !== null);

/** The pages `keys` names, in the Board's order, each once. */
export function outPages(board: Board, keys: readonly string[]): OutPage[] {
  const wanted = new Set(keys);
  return board.pages
    .filter(({ key }) => wanted.has(key))
    .map(({ doc, page, turn, size }) => ({
      doc,
      page,
      turn,
      size: [size[0], size[1]],
    }));
}

/**
 * What the file is called, before it is made safe: after the PDF its first
 * page comes from (`stem`, its name without ".pdf"), with the pages from it
 * counted from 1. Pages that follow on are named as a run ("Lease, pages
 * 3-5"); any others are counted ("Lease, 4 pages"), blank ones too.
 */
export function outName(
  stem: string,
  pages: readonly { doc: string | null; page: number }[],
): string {
  const count = pages.length;
  const first = pages.find(({ doc }) => doc !== null);
  if (!first) return `${stem}, ${count === 1 ? '1 page' : `${count} pages`}`;
  if (count === 1) return `${stem}, page ${first.page + 1}`;
  const run = pages.every(
    ({ doc, page }, index) =>
      doc === first.doc && page === pages[0].page + index,
  );
  if (run) return `${stem}, pages ${first.page + 1}-${first.page + count}`;
  return `${stem}, ${count} pages`;
}

/** What is said once pages were copied. */
export const copiedWords = (count: number) =>
  `Copied ${count === 1 ? 'the page' : `${count} pages`} as a PDF. Paste in the Finder, Mail or another PDF tool.`;

/** Whether a point in the window's pixels is outside a window of this
 *  size: where a drag of pages becomes a drag of a file. */
export const outsideWindow = (
  at: { x: number; y: number },
  size: { width: number; height: number },
) => at.x < 0 || at.y < 0 || at.x >= size.width || at.y >= size.height;
