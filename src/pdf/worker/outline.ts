// Reads a PDF's bookmarks, with the page each goes to.
//
// A bookmark that goes nowhere in this PDF, as one to a web page does, is
// told without a page; its address is never told, as the page would have
// nothing it should do with it. Titles lose characters that are never told.
//
// No Electron import.
import {
  MAX_OUTLINE,
  MAX_OUTLINE_DEPTH,
  MAX_TITLE,
  type OutlineItem,
  told,
} from '../../../shared/pdf/text';
import type { AskWork } from './context';
import type { EngineDocument } from './engine';
import { heldDocument } from './open';

type EngineItem = NonNullable<
  ReturnType<EngineDocument['loadOutline']>
>[number];

/** The bookmarks of `document`, at most `MAX_OUTLINE`, as deep as allowed. */
export function outlineOf(document: EngineDocument): OutlineItem[] {
  let loaded: EngineItem[] | null;
  try {
    loaded = document.loadOutline();
  } catch {
    // Damaged bookmarks are as none: the pages are still there.
    return [];
  }
  const count = document.countPages();
  let seen = 0;
  const list = (items: EngineItem[] | undefined, depth: number) => {
    const out: OutlineItem[] = [];
    if (!items || depth > MAX_OUTLINE_DEPTH) return out;
    for (const item of items) {
      if (seen >= MAX_OUTLINE) break;
      seen += 1;
      // A bookmark that goes out of the PDF (to another file, an app or a
      // web page) is given no page, though the engine may read one from
      // the end of its address: it goes nowhere here.
      const outside = typeof item.uri === 'string' && !item.uri.startsWith('#');
      const page = outside ? null : item.page;
      out.push({
        title: told(String(item.title ?? ''))
          .replace(/\s+/gu, ' ')
          .trim()
          .slice(0, MAX_TITLE),
        page:
          typeof page === 'number' &&
          Number.isInteger(page) &&
          page >= 0 &&
          page < count
            ? page
            : null,
        open: Boolean(item.open),
        down: list(item.down, depth + 1),
      });
    }
    return out;
  };
  return list(loaded ?? [], 0);
}

export const answerOutline: AskWork<'outline'> = async (ask) =>
  outlineOf(await heldDocument(ask.doc));
