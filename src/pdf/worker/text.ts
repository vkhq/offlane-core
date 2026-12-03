// Reads a page's words, with where each is on the page, and says whether
// the page looks blank or scanned.
//
// The engine gives each character with its outline, in places on the page
// as it is seen, in the order the text is read (it puts right text written
// right to left, and opens out ligatures into their letters). How those
// become words is decided in shared/pdf/text.ts.
//
// No Electron import.
import {
  type Box,
  type PageText,
  type ReadBlock,
  type ReadWord,
  inkShare,
  looksBlank,
  looksScanned,
  plainWords,
  wordsOf,
} from '../../../shared/pdf/text';
import { type AskWork, WorkFailure } from './context';
import { type Engine, type EngineDocument, loadEngine } from './engine';
import { heldDocument } from './open';

/** Said when a page is asked for that the PDF doesn't have. */
export const NO_PAGE = 'This PDF doesn’t have that page.';

/** The most characters read from one page; past it, the rest are left. */
const MAX_CHARS = 400_000;
/** The longer side of the small picture a page's ink is measured on. */
const INK_SIDE = 200;

type Quad = readonly number[];

/** The box around a character's outline, given as four corners. */
function boxOf(quad: Quad, x0: number, y0: number): Box {
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return [left - x0, top - y0, Math.max(...xs) - left, Math.max(...ys) - top];
}

/** What is read from one page. */
export interface ReadPage {
  words: ReadWord[];
  /** Where its pictures are. */
  pictures: Box[];
  width: number;
  height: number;
}

type EnginePage = ReturnType<EngineDocument['loadPage']>;

/** The page `index` of `document`, which must have it. */
export function loadPageOf(
  document: EngineDocument,
  index: number,
): EnginePage {
  if (index >= document.countPages()) throw new WorkFailure(NO_PAGE);
  return document.loadPage(index);
}

/** Reads the words and pictures of an open page. */
export function readLoadedPage(page: EnginePage): ReadPage {
  const [x0, y0, x1, y1] = page.getBounds();
  const blocks: ReadBlock[] = [];
  const pictures: Box[] = [];
  let chars = 0;
  const text = page.toStructuredText('preserve-images');
  try {
    let block: ReadBlock | null = null;
    let line: ReadBlock[number] | null = null;
    text.walk({
      onImageBlock: (bbox) => {
        pictures.push([
          bbox[0] - x0,
          bbox[1] - y0,
          bbox[2] - bbox[0],
          bbox[3] - bbox[1],
        ]);
      },
      beginTextBlock: () => {
        block = [];
        blocks.push(block);
      },
      beginLine: () => {
        line = [];
        block?.push(line);
      },
      onChar: (c, _origin, _font, _size, quad) => {
        if (!line || chars >= MAX_CHARS) return;
        chars += 1;
        line.push({ c, box: boxOf(quad, x0, y0) });
      },
      endLine: () => {
        line = null;
      },
      endTextBlock: () => {
        block = null;
      },
    });
  } finally {
    text.destroy();
  }
  return { words: wordsOf(blocks), pictures, width: x1 - x0, height: y1 - y0 };
}

/** How much of a page is ink, drawn small in grey with its annotations. */
function inkOf(engine: Engine, page: EnginePage): number {
  const [x0, y0, x1, y1] = page.getBounds();
  const longest = Math.max(x1 - x0, y1 - y0);
  if (!(longest > 0)) return 0;
  const scale = INK_SIDE / longest;
  const pixmap = page.toPixmap(
    [scale, 0, 0, scale, -x0 * scale, -y0 * scale],
    engine.ColorSpace.DeviceGray,
    false,
    true,
  );
  try {
    return inkShare(pixmap.getPixels());
  } finally {
    pixmap.destroy();
  }
}

/** What page `index` of `document` holds as text. */
export async function pageText(
  document: EngineDocument,
  index: number,
): Promise<PageText> {
  const engine = await loadEngine();
  const page = loadPageOf(document, index);
  try {
    const read = readLoadedPage(page);
    // Only a page with no words is drawn to see whether it is blank: one
    // with words never is.
    const blank = read.words.length === 0 && looksBlank(0, inkOf(engine, page));
    return {
      page: index,
      words: plainWords(read.words),
      blank,
      scanned: looksScanned(read.pictures, read.width, read.height),
    };
  } finally {
    page.destroy();
  }
}

export const answerText: AskWork<'text'> = async (ask) =>
  pageText(await heldDocument(ask.doc), ask.page);
