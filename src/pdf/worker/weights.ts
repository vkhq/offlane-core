// What each page of an open PDF takes of its file: the objects it uses
// (its contents, pictures, fonts, notes on it) and how big each is, with
// the first and last page using it. Main gathers the answers (see
// shared/pdf/weights.ts) so Split PDF can say how big each part will be,
// and cut parts under a size.
//
// Each ask looks through pages for a short while and then answers with how
// far it got; main asks again from there. So a long PDF never holds the
// reader for long, and pictures of the pages on screen are drawn in
// between.
//
// Sizes are rough and lean high: an object is counted as written out
// plainly, with room for its number and its place in the file's list,
// though the file may keep it packed.
//
// No Electron import, so tests load it under plain Node.
import {
  MAX_PART_OBJECTS,
  type WeightsPart,
} from '../../../shared/pdf/weights';
import { CANCELLED } from '../messages';
import { type AskWork, WorkFailure } from './context';
import type { EngineDocument } from './engine';
import { heldDocument } from './open';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocument['newDictionary']>;

/** How long one ask looks through pages, in ms, before it answers. */
export const WEIGHTS_SLICE_MS = 100;
/** How many pages are looked through between letting messages through. */
const PAGES_BETWEEN_BREATHS = 8;
/** What an object takes round its own bytes: "12 0 obj … endobj" and its
 *  line in the file's list. */
const OBJECT_ROUND = 40;
/** The most objects one page is followed to; past that, the page is
 *  thought to take nothing more, so a hostile file can't hold the reader. */
const MOST_PER_PAGE = 20_000;

/** Said when the file isn't one whose objects can be read. */
const UNREADABLE = 'This PDF’s sizes couldn’t be worked out.';

/** Lets messages through, so one to stop is heard. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Kinds of object that are the PDF's own, not a page's: one reached from a
 *  page (by a link, say) is where following stops. */
const NOT_A_PAGES = new Set(['Page', 'Pages', 'Catalog', 'Outlines']);

/** Keys that lead from a page's things back up to what holds them, or to
 *  the document's own, which a part carries whatever its pages. */
const UPWARD = new Set(['Parent', 'P', 'StructTreeRoot']);

/** The name `object` holds, or nothing. */
const nameOf = (object: PdfObject) => (object.isName() ? object.asName() : '');

/** About how many bytes the object `ref` names takes in a file. */
function bytesOf(ref: PdfObject): number {
  try {
    if (ref.isStream()) {
      // A stream's bytes are as long as its dictionary says; the
      // dictionary itself is small, and taken as so.
      const length = ref.get('Length');
      const bytes = length.isNumber() ? length.asNumber() : 0;
      return (
        OBJECT_ROUND +
        128 +
        (Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0)
      );
    }
    return OBJECT_ROUND + ref.resolve().toString(true).length;
  } catch {
    return OBJECT_ROUND;
  }
}

/**
 * Each object `start` leads to, by number, with its bytes, given to
 * `take`. Following stops at the document's own objects (other pages, the
 * catalog) and never goes back up to what holds a thing. `skip` names
 * objects not to count or follow.
 */
function follow(
  start: readonly PdfObject[],
  take: (number: number, bytes: number) => void,
  skip: ReadonlySet<number> = new Set(),
  most = MOST_PER_PAGE,
) {
  const seen = new Set<number>();
  const stack = [...start];
  let counted = 0;
  while (stack.length > 0 && counted < most) {
    const object = stack.pop() as PdfObject;
    try {
      if (object.isIndirect()) {
        const number = object.asIndirect();
        if (seen.has(number) || skip.has(number)) continue;
        seen.add(number);
        if (!object.isDictionary() && !object.isArray()) {
          // A number, name or string kept on its own still takes room.
          if (!object.isNull()) take(number, bytesOf(object));
          continue;
        }
        if (
          object.isDictionary() &&
          NOT_A_PAGES.has(nameOf(object.get('Type')))
        )
          continue;
        take(number, bytesOf(object));
        counted += 1;
      }
      if (object.isDictionary()) {
        object.forEach((value, key) => {
          if (!UPWARD.has(String(key))) stack.push(value);
        });
      } else if (object.isArray()) {
        object.forEach((value) => stack.push(value));
      }
    } catch {
      // A damaged object takes what the rest says; the page still counts.
    }
  }
}

/** What every part carries whatever its pages: what the catalog holds but
 *  its pages and bookmarks, and the document's facts. */
function commonOf(pdf: PdfDocument): number {
  let bytes = 0;
  try {
    const trailer = pdf.getTrailer();
    const root = trailer.get('Root');
    const start: PdfObject[] = [];
    // The catalog itself, without what is left for pages and bookmarks.
    if (root.isIndirect()) {
      bytes += bytesOf(root);
      root.forEach((value, key) => {
        if (!['Pages', 'Outlines', 'StructTreeRoot'].includes(String(key)))
          start.push(value);
      });
    }
    const info = trailer.get('Info');
    if (info.isIndirect()) start.push(info);
    const own = root.isIndirect() ? [root.asIndirect()] : [];
    follow(start, (_number, size) => (bytes += size), new Set(own));
  } catch {
    // Without a readable catalog there is nothing more to count.
  }
  return bytes;
}

/** The objects page `index` uses, with their bytes, given to `take`. */
function pageObjects(
  pdf: PdfDocument,
  index: number,
  take: (number: number, bytes: number) => void,
) {
  const page = pdf.findPage(index);
  const start: PdfObject[] = [];
  // The page itself is followed from its own keys, as a page reached from
  // it stops the following.
  if (page.isIndirect()) take(page.asIndirect(), bytesOf(page));
  page.forEach((value, key) => {
    if (!UPWARD.has(String(key))) start.push(value);
  });
  // What it takes from the pages above it: its resources, most often.
  if (page.get('Resources').isNull()) {
    const inherited = page.getInheritable('Resources');
    if (!inherited.isNull()) start.push(inherited);
  }
  follow(start, take, new Set(page.isIndirect() ? [page.asIndirect()] : []));
}

/**
 * What the pages of `document` from `from` on use, for as long as one ask
 * looks: the objects, with their bytes and the pages using them, and the
 * page to go on from.
 */
export async function weightsFrom(
  document: EngineDocument,
  from: number,
  signal?: AbortSignal,
): Promise<WeightsPart> {
  const pdf = document.asPDF();
  if (!pdf) throw new WorkFailure(UNREADABLE);
  const count = document.countPages();
  if (from >= count)
    return { pages: count, objects: [], common: 0, next: null };
  const started = performance.now();
  const found = new Map<number, [number, number, number]>();
  let page = from;
  for (; page < count; page++) {
    if ((page - from) % PAGES_BETWEEN_BREATHS === PAGES_BETWEEN_BREATHS - 1)
      await breathe();
    if (signal?.aborted) throw new WorkFailure(CANCELLED);
    try {
      pageObjects(pdf, page, (number, bytes) => {
        const known = found.get(number);
        if (known) known[2] = page;
        else found.set(number, [bytes, page, page]);
      });
    } catch {
      // A page that can't be read takes nothing that can be counted.
    }
    if (
      performance.now() - started >= WEIGHTS_SLICE_MS ||
      found.size >= MAX_PART_OBJECTS / 2
    )
      break;
  }
  const objects: number[] = [];
  for (const [number, [bytes, first, last]] of found) {
    objects.push(number, bytes, first, last);
  }
  return {
    pages: count,
    objects,
    common: from === 0 ? commonOf(pdf) : 0,
    next: page + 1 < count ? page + 1 : null,
  };
}

export const answerWeights: AskWork<'weights'> = async (ask, { signal }) =>
  weightsFrom(await heldDocument(ask.doc), ask.from, signal);
