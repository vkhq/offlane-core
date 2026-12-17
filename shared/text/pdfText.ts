// SPDX-License-Identifier: GPL-3.0-or-later
// Extract Text on a PDF: which pages have text of their own and which need
// to be recognized, the words of a page as the lines layout works from, the
// order pages are recognized in, and what the person is told of it.
//
// A page's own text is used wherever it has some, even on a scanned page,
// whose words are then a layer some earlier recognition put under its
// picture. A page with no words is recognized unless it is blank: as well
// as scans, that reads a photograph of a sign, or text drawn as shapes.
//
// No Electron, Node or React imports, so every side loads it.
import type { RecognizedLine } from '../helper/protocol';
import type { Word } from '../pdf/text';

/** What is known of a page before deciding how to read it. */
/** What a page's own text says of it: how many words, whether it looks
 *  blank, and whether it is mostly a picture, as a scan is. */
export type PageFacts = { words: number; blank: boolean; scanned?: boolean };

/** How many pages are drawn and recognized at a time: few enough that the
 *  pictures waiting never take much room on disk, enough that the helper
 *  isn't started again for every page. */
export const RECOGNIZE_BATCH = 8;

/** The pages (from 0) whose text has to be recognized: those with no
 *  words of their own that aren't blank. */
export function pagesToRecognize(pages: readonly PageFacts[]): number[] {
  const found: number[] = [];
  for (const [page, facts] of pages.entries()) {
    // A scanned picture is read even when it holds little ink, as a slip
    // with one line on it does: it only looks blank.
    if (facts.words === 0 && (!facts.blank || facts.scanned)) found.push(page);
  }
  return found;
}

/** Whether a PDF whose pages say so is a scan: no page has words of its
 *  own, and some are to be recognized. Convert PDF refuses such a PDF, as
 *  converting it would give pictures and no words. */
export const isScan = (pages: readonly PageFacts[]): boolean =>
  pages.every((page) => page.words === 0) && pagesToRecognize(pages).length > 0;

/** `pages` in runs of at most `size`, in order. */
export function inBatches<T>(pages: readonly T[], size: number): T[][] {
  const runs: T[][] = [];
  const step = Math.max(1, Math.floor(size));
  for (let at = 0; at < pages.length; at += step) {
    runs.push(pages.slice(at, at + step));
  }
  return runs;
}

/** A number kept within 0 and 1; anything else (NaN) is 0. */
const share = (value: number) =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

/**
 * A page's words as the lines recognition would have given for it, so its
 * own text is laid out as recognized text is: each line's words joined by
 * a space, with a box around them as shares of a page `width` by `height`
 * points. A word broken by a hyphen keeps it here, as printed; layout
 * joins it again when lines are joined.
 */
export function pdfLines(
  words: readonly Word[],
  width: number,
  height: number,
): RecognizedLine[] {
  if (!(width > 0) || !(height > 0)) return [];
  const lines: RecognizedLine[] = [];
  let at = 0;
  while (at < words.length) {
    const line = words[at].line;
    let end = at;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    const texts: string[] = [];
    while (end < words.length && words[end].line === line) {
      const [x, y, w, h] = words[end].box;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + w);
      y1 = Math.max(y1, y + h);
      texts.push(words[end].text);
      end += 1;
    }
    at = end;
    const left = share(x0 / width);
    const top = share(y0 / height);
    lines.push({
      text: texts.join(' '),
      box: [
        left,
        top,
        Math.max(0, share(x1 / width) - left),
        Math.max(0, share(y1 / height) - top),
      ],
      confidence: 1,
    });
  }
  return lines;
}

/** Each page's text, written out, as one: a blank line between pages, and
 *  pages with no text left out. */
export function joinPages(texts: readonly string[]): string {
  const kept = texts.map((text) => text.trim()).filter(Boolean);
  return kept.length ? `${kept.join('\n\n')}\n` : '';
}

const pagesWord = (count: number) => (count === 1 ? 'page' : 'pages');

/**
 * What the person is told of how a PDF's text was found: "Read 3 pages
 * from their text and recognized 9.", or only one of the two; null when no
 * page needed recognizing, as then there is nothing to tell. Pages that
 * couldn't be drawn to be read are said too.
 */
export function readNote(
  own: number,
  recognized: number,
  notDrawn = 0,
): string | null {
  const parts: string[] = [];
  if (recognized > 0) {
    parts.push(
      own > 0
        ? `Read ${own} ${pagesWord(own)} from their text and recognized ${recognized}.`
        : `Recognized the text on ${recognized} ${pagesWord(recognized)}.`,
    );
  }
  if (notDrawn > 0) {
    parts.push(
      notDrawn === 1
        ? '1 page couldn’t be drawn to be read, so it was left out.'
        : `${notDrawn} pages couldn’t be drawn to be read, so they were left out.`,
    );
  }
  return parts.length ? parts.join(' ') : null;
}

/**
 * How far along reading a PDF is, from 0 to 100: its own text is quick to
 * read, so reading it takes the first tenth (all of it when nothing needs
 * recognizing); recognizing `recognize` pages takes the rest, of which
 * `recognized` are done and the batch going is `batch` (0 to 1) along.
 */
export function readProgress(
  textShare: number,
  recognize: number,
  recognized: number,
  batch = 0,
): number {
  if (recognize === 0) return share(textShare) * 100;
  const pages = Math.min(recognize, recognized + share(batch));
  return 10 * share(textShare) + 90 * share(pages / recognize);
}
