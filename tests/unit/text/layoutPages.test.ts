// SPDX-License-Identifier: GPL-3.0-or-later
// The pages of one document laid out together: a heading is found the same
// way on every page, so a title the size of one page's is a title on the
// others too, whatever else is on them.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { RecognizedLine } from '../../../shared/helper/protocol';
import {
  layoutPages,
  layoutParagraphs,
  writeParagraphs,
} from '../../../shared/text/layout';

/** A line of `text` with its box: left, top, width, and a height that
 *  stands for the size of its text. */
const line = (text: string, y: number, h: number, w = 0.6): RecognizedLine => ({
  text,
  box: [0.1, y, w, h],
  confidence: 1,
});

/** A page with a title of height `title` at its top, then `body` lines of
 *  height `size`, close together, further down. */
function titled(
  title: string,
  titleSize: number,
  body: string[],
  size: number,
): RecognizedLine[] {
  return [
    line(title, 0.05, titleSize, 0.4),
    ...body.map((text, i) => line(text, 0.15 + i * (size + 0.008), size)),
  ];
}

/** A first page whose title is clearly larger than its body text, and a
 *  second whose title is as large, but whose body text, as recognition
 *  measured it, is a little larger than the first page's: on its own, its
 *  title isn't set apart enough to be a heading. */
const garden = titled(
  'Garden Notes for Spring',
  0.04,
  ['Sow peas in March.', 'Lift the leeks.', 'Mulch the beds.', 'Prune.'],
  0.028,
);
const shed = titled(
  'Shed Inventory',
  0.04,
  ['Two spades', 'One rake', 'A coiled hose'],
  0.032,
);

const markdown = { format: 'Markdown', keepLineBreaks: false } as const;

/** The headings of each page, as levels by paragraph. */
const levels = (pages: { heading: number }[][]) =>
  pages.map((page) => page.map((one) => one.heading));

describe('the pages of one document', () => {
  test('a title the size of another page’s is a heading there too', () => {
    // Each page alone: only the first page's title is set apart.
    assert.equal(layoutParagraphs(garden)[0].heading, 2);
    assert.equal(layoutParagraphs(shed)[0].heading, 0);
    const pages = layoutPages([
      { lines: garden, height: 792 },
      { lines: shed, height: 792 },
    ]);
    assert.deepEqual(levels(pages), [
      [2, 0],
      [2, 0],
    ]);
    assert.deepEqual(
      pages.map((page) => writeParagraphs(page, markdown).split('\n')[0]),
      ['## Garden Notes for Spring', '## Shed Inventory'],
    );
  });

  test('whichever page the heading is found on first', () => {
    const pages = layoutPages([
      { lines: shed, height: 792 },
      { lines: garden, height: 792 },
    ]);
    assert.deepEqual(levels(pages), [
      [2, 0],
      [2, 0],
    ]);
  });

  test('a page’s own headings are found as on a page alone', () => {
    const big = titled('A Big Title', 0.06, ['Body', 'text', 'here'], 0.03);
    const pages = layoutPages([
      { lines: big, height: 792 },
      { lines: garden, height: 792 },
    ]);
    assert.deepEqual(levels(pages), [
      layoutParagraphs(big).map((one) => one.heading),
      layoutParagraphs(garden).map((one) => one.heading),
    ]);
    assert.equal(pages[0][0].heading, 1);
  });

  test('text no larger than its own page’s body text isn’t a heading', () => {
    // As large as the first page's title, but so is all of the page.
    const large = titled('Large Print', 0.04, ['All', 'of', 'it'], 0.04);
    const pages = layoutPages([
      { lines: garden, height: 792 },
      { lines: large, height: 792 },
    ]);
    assert.deepEqual(levels(pages)[1], [0, 0]);
  });

  test('a paragraph of more lines than a heading has isn’t one', () => {
    const long = [
      ...[0, 1, 2, 3].map((i) =>
        line(`Large line ${i}`, 0.05 + i * 0.045, 0.04),
      ),
      ...['Small', 'body', 'text', 'lines', 'here'].map((text, i) =>
        line(text, 0.4 + i * 0.036, 0.032),
      ),
    ];
    const pages = layoutPages([
      { lines: garden, height: 792 },
      { lines: long, height: 792 },
    ]);
    assert.ok(pages[1].every((one) => one.heading === 0));
  });

  test('sizes are measured in points, so pages of other sizes are alike', () => {
    // The same shares of a page half as tall are text half as large: the
    // second title is smaller than the first page's, so it isn't one.
    const pages = layoutPages([
      { lines: garden, height: 792 },
      { lines: shed, height: 396 },
    ]);
    assert.deepEqual(levels(pages)[1], [0, 0]);
  });

  test('with no heading anywhere, each page is as it is alone', () => {
    const flat = titled('Plain', 0.03, ['All', 'one', 'size'], 0.03);
    const pages = layoutPages([
      { lines: flat, height: 792 },
      { lines: shed, height: 792 },
    ]);
    assert.deepEqual(pages, [layoutParagraphs(flat), layoutParagraphs(shed)]);
  });

  test('pages with no lines, or no height, are laid out all the same', () => {
    const pages = layoutPages([
      { lines: [], height: 792 },
      { lines: garden, height: Number.NaN },
      { lines: shed, height: 0 },
    ]);
    assert.deepEqual(levels(pages), [[], [2, 0], [2, 0]]);
  });
});
