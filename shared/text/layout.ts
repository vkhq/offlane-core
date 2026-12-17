// SPDX-License-Identifier: GPL-3.0-or-later
// The lines text recognition found in a picture, put back together as a
// person would read them: columns one after the other, lines joined into
// paragraphs, and, in Markdown, larger lines as headings.
//
// Recognition gives each line on its own, with a box: where it is, measured
// from the picture's top left, as shares of its width and height. Nothing
// says which lines belong together, so it is worked out from the boxes:
//
// 1. Lines whose boxes share a height on the picture are a row.
// 2. Rows are gathered into blocks, top to bottom. A block is either one
//    column of text, or several columns side by side with a clear gutter
//    between them that no line crosses. A line that crosses the gutter (a
//    title over two columns, a footnote under them) starts a new block.
// 3. Each column of a block is read top to bottom, and its lines are cut
//    into paragraphs where the space between two lines is larger than the
//    space between lines usually is, where the text changes size, or where
//    a line is indented in text that is otherwise flush left.
//
// No Electron, Node or React imports, so every side loads it.
import type { RecognizedLine } from '../helper/protocol';

/** The formats text can be saved in. */
export type TextFormat = 'Plain Text' | 'Markdown';

export const TEXT_FORMATS: readonly TextFormat[] = ['Plain Text', 'Markdown'];

/** How the text is written out. */
export type LayoutOptions = {
  format: TextFormat;
  /** Keep each line as the picture has it; otherwise a paragraph's lines
   *  are joined into one, as the text would be typed. */
  keepLineBreaks: boolean;
};

/** A paragraph: its lines in reading order, and, for a heading, its level
 *  (1 for the largest text); 0 for body text. */
export type Paragraph = { lines: string[]; heading: 0 | 1 | 2 };

/** A line as laid out here: its text and its edges, as shares of the
 *  picture (top left is 0, 0). */
type Box = {
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
};

/** The narrowest space, as a share of the picture's width, that counts as
 *  a gutter between columns: wider than the space between words, which
 *  recognition sometimes splits a line at. */
const GUTTER = 0.02;

const height = (box: Box) => box.bottom - box.top;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** A number kept within 0 and 1; anything else (NaN) is 0. */
const share = (value: number) =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

/** The lines as boxes, without those with no words. Line breaks and other
 *  control characters inside a line become spaces. */
function boxesOf(lines: readonly RecognizedLine[]): Box[] {
  const boxes: Box[] = [];
  for (const line of lines) {
    // oxlint-disable-next-line no-control-regex
    const text = line.text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!text) continue;
    const [x, y, w, h] = line.box;
    const left = share(x);
    const top = share(y);
    boxes.push({
      text: text.replace(/\s+/g, ' '),
      left,
      top,
      right: Math.max(left, share(x + w)),
      bottom: Math.max(top, share(y + h)),
    });
  }
  return boxes;
}

/** Whether two boxes share some of the picture's width: one is over the
 *  other, so they are never pieces of one line. */
const stacked = (a: Box, b: Box) =>
  Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0;

/**
 * The boxes in rows, top to bottom: a box joins a row when it shares at
 * least a third of the smaller height with the stretch of the picture's
 * height the row covers, and is beside every box in it, not over or under
 * one (recognition can give a line a box much taller than its text, that
 * reaches down into the next). Each row's boxes are left to right. Taken in
 * order from the top, a row that ends above a box can take no later box,
 * so only the rows still open are looked at: this stays quick for the
 * many thousands of lines a dense page can have.
 */
function rowsOf(boxes: Box[]): Box[][] {
  type Row = { boxes: Box[]; top: number; bottom: number; least: number };
  const rows: Row[] = [];
  let open: Row[] = [];
  for (const box of [...boxes].sort((a, b) => a.top - b.top)) {
    open = open.filter((row) => row.bottom > box.top);
    const row = open.find(
      (one) =>
        Math.min(one.bottom, box.bottom) - Math.max(one.top, box.top) >
          Math.min(height(box), one.least) / 3 &&
        !one.boxes.some((other) => stacked(other, box)),
    );
    if (row) {
      row.boxes.push(box);
      row.bottom = Math.max(row.bottom, box.bottom);
      row.least = Math.min(row.least, height(box));
    } else {
      const made = {
        boxes: [box],
        top: box.top,
        bottom: box.bottom,
        least: height(box),
      };
      rows.push(made);
      open.push(made);
    }
  }
  return rows.map((row) => row.boxes.sort((a, b) => a.left - b.left));
}

type Span = [number, number];

/** The stretches across the picture that `spans` and `boxes` cover, left
 *  to right, with spaces narrower than a gutter closed up. There are never
 *  more than about one for each gutter's width across the picture. */
function spansOf(boxes: Box[], spans: Span[] = []): Span[] {
  const all: Span[] = [
    ...spans,
    ...boxes.map((box): Span => [box.left, box.right]),
  ].sort((a, b) => a[0] - b[0]);
  const found: Span[] = [];
  for (const [left, right] of all) {
    const last = found.at(-1);
    if (last && left - last[1] < GUTTER) last[1] = Math.max(last[1], right);
    else found.push([left, right]);
  }
  return found;
}

/** The gutters between boxes: the middle of each clear space no box
 *  crosses, with boxes on both sides of it. */
function guttersOf(boxes: Box[]): number[] {
  const found = spansOf(boxes);
  return found.slice(1).map(([left], i) => (found[i][1] + left) / 2);
}

/** The rows gathered into blocks, top to bottom (see the top of the file).
 *  A block's stretches across the picture are kept as it grows, so each
 *  row is weighed against them rather than against every box again. */
function blocksOf(rows: Box[][]): Box[][] {
  const blocks: Box[][] = [];
  let block: Box[] = [];
  let spans: Span[] = [];
  for (const row of rows) {
    const together = spansOf(row, spans);
    const fits =
      block.length > 0 &&
      (together.length > 1 ||
        (spans.length === 1 && spansOf(row).length === 1));
    if (!fits && block.length) {
      blocks.push(block);
      block = [];
    }
    for (const box of row) block.push(box);
    spans = fits ? together : spansOf(row);
  }
  if (block.length) blocks.push(block);
  return blocks;
}

/** Characters written without spaces between words: Chinese and Japanese. */
const UNSPACED =
  /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

/** Whether two pieces of text go together without a space: between
 *  Chinese or Japanese characters. */
const unspaced = (before: string, after: string) =>
  UNSPACED.test(before.at(-1) ?? '') || UNSPACED.test(after[0] ?? '');

/** Pieces of text as one, with spaces between them (see `unspaced`).
 *  Joined once at the end, not piece by piece, as a row can have very
 *  many pieces. */
function joinPieces(pieces: readonly string[]): string {
  return pieces
    .map((piece, i) =>
      i === 0 || unspaced(pieces[i - 1], piece) ? piece : ` ${piece}`,
    )
    .join('');
}

/** A column's boxes as lines, top to bottom: boxes on one row (a line
 *  recognition split in two) become one line, left to right. */
function linesOf(column: Box[]): Box[] {
  return rowsOf(column).map((row) => {
    const line = { ...row[0], text: joinPieces(row.map((box) => box.text)) };
    for (const box of row) {
      line.left = Math.min(line.left, box.left);
      line.top = Math.min(line.top, box.top);
      line.right = Math.max(line.right, box.right);
      line.bottom = Math.max(line.bottom, box.bottom);
    }
    return line;
  });
}

/** A block's columns, left to right, each as its lines top to bottom. A
 *  box goes in the column its middle is in. */
function columnsOf(block: Box[]): Box[][] {
  const gutters = guttersOf(block);
  const columns: Box[][] = gutters.map(() => []);
  columns.push([]);
  for (const box of block) {
    const middle = (box.left + box.right) / 2;
    const at = gutters.findIndex((gutter) => middle < gutter);
    columns[at < 0 ? gutters.length : at].push(box);
  }
  return columns.filter((column) => column.length).map(linesOf);
}

/**
 * Whether a paragraph ends between `above` and `below`, two lines of one
 * column: a larger space than the column's lines usually have between
 * them (`usualGap`), a change in the size of the text, or, in a column
 * whose lines are flush left (`flushLeft`, at `margin`), an indented line.
 */
function breaksBetween(
  above: Box,
  below: Box,
  usualGap: number,
  flushLeft: boolean,
  margin: number,
): boolean {
  const smaller = Math.min(height(above), height(below));
  const larger = Math.max(height(above), height(below));
  if (smaller <= 0 || larger / smaller > 1.3) return true;
  // Lines spaced as most are carry on, unless that space is more than a
  // line's height: text with a blank line between every line has no
  // paragraphs of more than one line.
  const gap = below.top - above.bottom;
  const most = Math.min(2 * usualGap, 1.2 * smaller);
  if (gap > Math.max(0.75 * smaller, most)) return true;
  if (flushLeft) {
    const indent = (edge: number) => edge - margin > 0.8 * smaller;
    if (indent(below.left) && !indent(above.left)) return true;
  }
  return false;
}

/** A column's lines as paragraphs, each with its lines' height. */
function paragraphsOf(lines: Box[]): { lines: Box[]; size: number }[] {
  if (lines.length === 0) return [];
  const gaps = lines
    .slice(1)
    .map((line, i) => line.top - lines[i].bottom)
    .filter((gap) => gap > 0);
  const usualGap = median(gaps);
  const margin = lines.reduce((least, line) => Math.min(least, line.left), 1);
  const flush = lines.filter(
    (line) => line.left - margin < 0.5 * height(line),
  ).length;
  // Centred text has its lines start all over; only text that mostly
  // starts at one edge has indents to go by.
  const flushLeft = lines.length >= 3 && flush / lines.length >= 0.6;
  const found: Box[][] = [[lines[0]]];
  for (let i = 1; i < lines.length; i++) {
    if (breaksBetween(lines[i - 1], lines[i], usualGap, flushLeft, margin)) {
      found.push([lines[i]]);
    } else {
      found[found.length - 1].push(lines[i]);
    }
  }
  return found.map((group) => ({
    lines: group,
    size: median(group.map(height)),
  }));
}

/** The most lines a heading has: more is a paragraph of large text. */
const HEADING_LINES = 3;

/** A paragraph of a page before its heading is known: its lines, and the
 *  height they have, in the units the page is measured in. */
type Sized = { lines: string[]; size: number };

/** A page's paragraphs in reading order, each with its size, and the size
 *  of its body text: the size most of its lines have. Sizes are shares of
 *  the picture's height, times `scale`. */
function sizedParagraphs(
  lines: readonly RecognizedLine[],
  scale = 1,
): { paragraphs: Sized[]; body: number } {
  const boxes = boxesOf(lines);
  if (boxes.length === 0) return { paragraphs: [], body: 0 };
  const found = blocksOf(rowsOf(boxes)).flatMap((block) =>
    columnsOf(block).flatMap(paragraphsOf),
  );
  return {
    paragraphs: found.map(({ lines: group, size }) => ({
      lines: group.map((line) => line.text),
      size: size * scale,
    })),
    body: median(found.flatMap((one) => one.lines.map(height))) * scale,
  };
}

/** The heading level of a paragraph of `size` with `count` lines, on a
 *  page whose body text is `body`: level 1 at about twice the size, 2 at
 *  clearly larger, else none. */
function levelOf(
  size: number,
  count: number,
  body: number,
): Paragraph['heading'] {
  if (!(body > 0) || count > HEADING_LINES) return 0;
  const ratio = size / body;
  return ratio >= 1.75 ? 1 : ratio >= 1.3 ? 2 : 0;
}

/** Only something set apart from the rest of its page is a heading: a page
 *  whose every paragraph would be one has none. */
const setApart = (paragraphs: Paragraph[]): Paragraph[] =>
  paragraphs.every((one) => one.heading)
    ? paragraphs.map((one) => ({ ...one, heading: 0 }))
    : paragraphs;

/**
 * The lines recognition found on one picture, as paragraphs in reading
 * order. A short paragraph of text clearly larger than most of the page's
 * is a heading: level 1 at about twice the size, else 2. A page all of one
 * size has none.
 */
export function layoutParagraphs(
  lines: readonly RecognizedLine[],
): Paragraph[] {
  const { paragraphs, body } = sizedParagraphs(lines);
  return setApart(
    paragraphs.map(({ lines: group, size }) => ({
      lines: group,
      heading: levelOf(size, group.length, body),
    })),
  );
}

/** One page of a document to lay out: its lines, with boxes as shares of
 *  the page, and the page's height, in points. */
export type PageLines = {
  lines: readonly RecognizedLine[];
  height: number;
};

/** How much larger than its page's body text a paragraph must be to take
 *  a heading's level from another page: larger, though not by as much as a
 *  page's own heading must be. */
const CARRIED_RATIO = 1.15;

/** How near a heading's size, from below, text must be to be a heading of
 *  its level on another page: recognition sizes the same text a little
 *  differently from line to line. */
const CARRIED_SIZE = 0.9;

/**
 * The pages of one document, each as `layoutParagraphs` lays it out, with
 * its headings found the same way on every page: a size that is a heading
 * on one page is a heading on the others too. Each page's own headings are
 * found by its body text first. Then a short paragraph on any page that is
 * at least about the size of a heading found anywhere, and larger than its
 * own page's body text, is a heading of that level as well, so a title the
 * size of the first page's is a title on every page, whatever else is on
 * them.
 */
export function layoutPages(pages: readonly PageLines[]): Paragraph[][] {
  // Sizes are in points, so pages of different sizes are measured alike.
  const sized = pages.map(({ lines, height: points }) =>
    sizedParagraphs(lines, Number.isFinite(points) && points > 0 ? points : 1),
  );
  const own = sized.map(({ paragraphs, body }) =>
    setApart(
      paragraphs.map(({ lines, size }) => ({
        lines,
        heading: levelOf(size, lines.length, body),
      })),
    ),
  );
  // The smallest heading of each level found on any page.
  const least = { 1: Infinity, 2: Infinity };
  for (const [at, page] of own.entries()) {
    for (const [i, paragraph] of page.entries()) {
      if (!paragraph.heading) continue;
      const size = sized[at].paragraphs[i].size;
      least[paragraph.heading] = Math.min(least[paragraph.heading], size);
    }
  }
  if (least[1] === Infinity && least[2] === Infinity) return own;
  return own.map((page, at) => {
    const { paragraphs, body } = sized[at];
    return setApart(
      page.map((paragraph, i) => {
        const { size } = paragraphs[i];
        if (
          paragraph.heading ||
          paragraph.lines.length > HEADING_LINES ||
          !(body > 0) ||
          size < CARRIED_RATIO * body
        ) {
          return paragraph;
        }
        const heading =
          size >= CARRIED_SIZE * least[1]
            ? 1
            : size >= CARRIED_SIZE * least[2]
              ? 2
              : 0;
        return heading ? { ...paragraph, heading } : paragraph;
      }),
    );
  });
}

/**
 * A paragraph's lines as one line of text: joined with spaces (none
 * between Chinese or Japanese characters), and a word broken over two lines
 * with a hyphen made whole again when it carries on in lower case.
 */
export function joinLines(lines: readonly string[]): string {
  // Only the end of the last line is looked at, and all are joined once:
  // a page can have many thousands of lines.
  const pieces: string[] = [];
  let last: string | undefined;
  for (const line of lines) {
    if (last === undefined) {
      pieces.push(line);
    } else if (
      /\p{L}[-\u00ad]$/u.test(last.slice(-2)) &&
      /^\p{Ll}/u.test(line)
    ) {
      pieces[pieces.length - 1] = pieces[pieces.length - 1].slice(0, -1);
      pieces.push(line);
    } else {
      pieces.push(unspaced(last, line) ? line : ` ${line}`);
    }
    last = line;
  }
  return pieces.join('');
}

/** A line of text as Markdown shows it, not as markup: characters that
 *  would format it are escaped, and so is anything at its start that would
 *  make it a heading, a list, a quote or a rule. */
export function escapeMarkdown(line: string): string {
  return line
    .replace(/[\\`*_[\]<~]/g, '\\$&')
    .replace(/^([#>+=|-])/, '\\$1')
    .replace(/^(\d+)([.)])/, '$1\\$2');
}

/**
 * The text recognized on one picture, written out: paragraphs with a blank
 * line between them. In Markdown, each line is escaped so it reads as
 * written, headings start with # or ##, and kept line breaks end with two
 * spaces so they show as breaks, not as spaces.
 */
export function layoutText(
  lines: readonly RecognizedLine[],
  options: LayoutOptions,
): string {
  return writeParagraphs(layoutParagraphs(lines), options);
}

/** Paragraphs laid out already, written out as `layoutText` writes them. */
export function writeParagraphs(
  laid: readonly Paragraph[],
  options: LayoutOptions,
): string {
  const markdown = options.format === 'Markdown';
  const paragraphs = laid.map((paragraph) => {
    if (markdown && paragraph.heading) {
      const mark = paragraph.heading === 1 ? '#' : '##';
      return `${mark} ${escapeMarkdown(joinLines(paragraph.lines))}`;
    }
    if (!options.keepLineBreaks) {
      const joined = joinLines(paragraph.lines);
      return markdown ? escapeMarkdown(joined) : joined;
    }
    return markdown
      ? paragraph.lines.map(escapeMarkdown).join('  \n')
      : paragraph.lines.join('\n');
  });
  return paragraphs.length ? `${paragraphs.join('\n\n')}\n` : '';
}
