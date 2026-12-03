// Finds words in a PDF, starting near the page shown.
//
// Pages are searched nearest first, so what is found near the page shown is
// kept when there is more than a search may find. Each ask searches for a
// short while and then answers with how far it got; main asks again from
// there. So a long PDF never holds the reader for long, and pictures of
// the pages on screen are drawn between one part and the next. An ask that
// is no longer wanted stops between pages.
//
// No Electron import.
import {
  type Hit,
  MAX_HITS,
  findIn,
  nearPage,
  searchFor,
} from '../../../shared/pdf/text';
import { CANCELLED } from '../messages';
import { type AskWork, WorkFailure } from './context';
import { heldDocument } from './open';
import { readLoadedPage } from './text';

/** How long one part of a search goes on for, in ms, before it answers. */
export const SEARCH_SLICE_MS = 150;
/** How many pages are searched between letting messages through. */
const PAGES_BETWEEN_BREATHS = 8;

/** Lets messages through, so one to stop is heard. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

export const answerSearch: AskWork<'search'> = async (ask, { signal }) => {
  const query = searchFor(ask.query);
  if (!query) return { hits: [], next: null };
  const document = await heldDocument(ask.doc);
  const count = document.countPages();
  const started = performance.now();
  const hits: Hit[] = [];
  for (let k = ask.skip; ; k++) {
    const index = nearPage(ask.from, count, k);
    if (index === null) return { hits, next: null };
    if ((k - ask.skip) % PAGES_BETWEEN_BREATHS === PAGES_BETWEEN_BREATHS - 1) {
      await breathe();
    }
    if (signal.aborted) throw new WorkFailure(CANCELLED);
    let page;
    try {
      page = document.loadPage(index);
    } catch {
      // A page that can't be read has no words to find.
      continue;
    }
    try {
      const { words } = readLoadedPage(page);
      hits.push(...findIn(words, query, index, MAX_HITS - hits.length));
    } catch {
      // As above: a damaged page is passed over, not the whole search.
    } finally {
      page.destroy();
    }
    if (
      hits.length >= MAX_HITS ||
      performance.now() - started >= SEARCH_SLICE_MS
    ) {
      return { hits, next: k + 1 < count ? k + 1 : null };
    }
  }
};
