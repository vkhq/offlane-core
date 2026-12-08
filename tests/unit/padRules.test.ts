// SPDX-License-Identifier: GPL-3.0-or-later
// Pad's rules, as pure functions: titles, previews, limits, the bin's time,
// paging, which pictures a page shows, and what a picture's bytes are.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkItemId } from '../../shared/launcher/commands';
import {
  binExpired,
  comparePages,
  MAX_PAD_TEXT_BYTES,
  MAX_PAD_TITLE,
  PAD_BIN_MS,
  PAD_TEXT_SCORE,
  padCursor,
  padIdOf,
  padItemId,
  padMatches,
  padPictureRef,
  padPreview,
  type PadSummary,
  padTextProblem,
  padTitle,
  pagePart,
  pictureChanges,
  pictureRefs,
  readPadCursor,
  sniffPicture,
  titleFromText,
} from '../../shared/launcher/pad';
import type { LauncherItem } from '../../shared/launcher/types';

const id = (n: number) => n.toString(16).padStart(32, '0');

const page = (n: number, more: Partial<PadSummary> = {}): PadSummary => ({
  id: id(n),
  title: `Page ${n}`,
  preview: '',
  created: n,
  updated: n,
  pinned: false,
  deleted: null,
  ...more,
});

describe('a page’s title', () => {
  test('comes from its first line with words, without Markdown’s marks', () => {
    assert.equal(titleFromText('# Shopping list\n- eggs'), 'Shopping list');
    assert.equal(
      titleFromText('\n\n  ## *Plans* for **May** ##\n'),
      'Plans for May',
    );
    assert.equal(titleFromText('- [x] Call the bank'), 'Call the bank');
    assert.equal(titleFromText('> A quote'), 'A quote');
    assert.equal(
      titleFromText('[Offlane](https://example.com) notes'),
      'Offlane notes',
    );
    assert.equal(titleFromText('![a cat](pad-picture:abc)\nText'), 'a cat');
  });

  test('skips a code fence, and is Untitled when there are no words', () => {
    assert.equal(titleFromText('```js\nlet a = 1;\n```'), 'let a = 1;');
    assert.equal(titleFromText(''), 'Untitled');
    assert.equal(titleFromText('\n  \n#\n'), 'Untitled');
  });

  test('is kept on one line, without what changes text’s direction, and cut short', () => {
    assert.equal(padTitle('a‮b\nc\td'), 'a b c d');
    const long = padTitle('x'.repeat(MAX_PAD_TITLE + 50));
    assert.equal(long.length, MAX_PAD_TITLE);
    assert.ok(long.endsWith('…'));
  });
});

describe('a page’s preview', () => {
  test('leaves out the line its title came from, and Markdown’s marks', () => {
    assert.equal(
      padPreview('# Groceries\n\n- **milk**\n- bread', 'Groceries'),
      'milk bread',
    );
    // A title given apart from the text leaves the text whole.
    assert.equal(padPreview('first line\nsecond', 'Mine'), 'first line second');
  });

  test('is cut short', () => {
    const preview = padPreview(`T\n${'word '.repeat(100)}`, 'T');
    assert.ok(preview.length <= 140);
    assert.ok(preview.endsWith('…'));
  });
});

describe('a page’s text', () => {
  test('may be as long as fits in one answer, measured as it is sent', () => {
    assert.equal(padTextProblem('hello'), null);
    assert.equal(padTextProblem(''), null);
    assert.equal(padTextProblem('a'.repeat(MAX_PAD_TEXT_BYTES - 10)), null);
    assert.ok(padTextProblem('a'.repeat(MAX_PAD_TEXT_BYTES)));
    // Each escapes into six bytes as JSON.
    assert.ok(padTextProblem('\u0001'.repeat(MAX_PAD_TEXT_BYTES / 5)));
    assert.ok(padTextProblem(42));
  });
});

describe('the bin', () => {
  test('keeps a page for thirty days', () => {
    assert.equal(PAD_BIN_MS, 30 * 24 * 60 * 60 * 1000);
    assert.equal(binExpired(null, 10 ** 13), false);
    assert.equal(binExpired(1000, 1000 + PAD_BIN_MS - 1), false);
    assert.equal(binExpired(1000, 1000 + PAD_BIN_MS), true);
  });
});

describe('lists in parts', () => {
  test('pinned first, then the latest changed; in the bin, the latest deleted', () => {
    const pages = [
      page(1),
      page(2, { pinned: true }),
      page(3),
      page(4, { deleted: 50 }),
      page(5, { deleted: 60, pinned: true }),
    ];
    assert.deepEqual(
      [...pages]
        .filter((p) => !p.deleted)
        .sort(comparePages)
        .map((p) => p.title),
      ['Page 2', 'Page 3', 'Page 1'],
    );
    const bin = pagePart(pages, { bin: true, cursor: null, limit: 10 });
    assert.deepEqual(
      bin.pages.map((p) => p.title),
      ['Page 5', 'Page 4'],
    );
  });

  test('a cursor goes on from where the last part ended, every page once', () => {
    const pages = Array.from({ length: 25 }, (_, n) =>
      page(n + 1, { pinned: n % 7 === 0, updated: (n * 37) % 11 }),
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let parts = 0; parts < 10; parts += 1) {
      const part = pagePart(pages, {
        bin: false,
        cursor: cursor === null ? null : readPadCursor(cursor),
        limit: 4,
      });
      seen.push(...part.pages.map((p) => p.id));
      if (!part.next) break;
      cursor = part.next;
    }
    assert.equal(seen.length, 25);
    assert.equal(new Set(seen).size, 25);
  });

  test('a cursor whose page has gone still finds its place', () => {
    const pages = [page(1), page(2), page(3), page(4)];
    const first = pagePart(pages, { bin: false, cursor: null, limit: 2 });
    assert.deepEqual(
      first.pages.map((p) => p.title),
      ['Page 4', 'Page 3'],
    );
    const rest = pagePart(
      pages.filter((p) => p.title !== 'Page 3'),
      { bin: false, cursor: readPadCursor(first.next), limit: 2 },
    );
    assert.deepEqual(
      rest.pages.map((p) => p.title),
      ['Page 2', 'Page 1'],
    );
    assert.equal(rest.next, null);
  });

  test('refuses what isn’t a cursor', () => {
    assert.ok(readPadCursor(padCursor(page(3))));
    for (const bad of [
      '',
      '2.1.x',
      `1.1.${id(1)}.more`,
      `1.99999999999999999.${id(1)}`,
      `1.-1.${id(1)}`,
      42,
      null,
    ]) {
      assert.equal(readPadCursor(bad), null, String(bad));
    }
  });
});

describe('pictures', () => {
  const a = 'a'.repeat(32);
  const b = 'b'.repeat(32);

  test('a page shows those its text refers to', () => {
    const text = `![one](${padPictureRef(a)}) and ![](pad-picture:${b}) and pad-picture:nope`;
    assert.deepEqual(pictureRefs(text), new Set([a, b]));
  });

  test('those a page stops showing are marked, and those it shows again unmarked', () => {
    assert.deepEqual(
      pictureChanges(
        [
          { id: a, unused: null },
          { id: b, unused: 5 },
        ],
        `![](pad-picture:${b})`,
      ),
      { unused: [a], used: [b] },
    );
    assert.deepEqual(
      pictureChanges([{ id: a, unused: null }], `![](pad-picture:${a})`),
      { unused: [], used: [] },
    );
  });

  test('are known by their bytes, not what they are said to be', () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0];
    const bytes = (...values: (number | string)[]) =>
      new Uint8Array(
        values.flatMap((value) =>
          typeof value === 'string'
            ? [...value].map((c) => c.charCodeAt(0))
            : [value],
        ),
      );
    assert.equal(sniffPicture(new Uint8Array(png)), 'image/png');
    assert.equal(sniffPicture(bytes(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
    assert.equal(sniffPicture(bytes('GIF89a')), 'image/gif');
    assert.equal(
      sniffPicture(bytes('RIFF', 0, 0, 0, 0, 'WEBPVP8 ')),
      'image/webp',
    );
    assert.equal(sniffPicture(bytes(0, 0, 0, 24, 'ftypheic')), 'image/heic');
    assert.equal(sniffPicture(bytes('<svg xmlns="')), null);
    assert.equal(sniffPicture(bytes('%PDF-1.7')), null);
    assert.equal(sniffPicture(new Uint8Array()), null);
  });
});

describe('rows in main search', () => {
  test('are named by the page’s random id alone', () => {
    assert.equal(padIdOf(padItemId(id(7))), id(7));
    for (const bad of [
      'pad:',
      'pad:XYZ',
      `pad:${id(1)}x`,
      `snippet:${id(1)}`,
      7,
    ]) {
      assert.equal(padIdOf(bad), null);
    }
  });

  test('can be acted on only once main has listed them', () => {
    const itemId = padItemId(id(3));
    assert.equal(checkItemId(itemId, new Set(), new Set()), null);
    assert.deepEqual(checkItemId(itemId, new Set(), new Set([itemId])), {
      kind: 'pad',
      itemId,
      id: id(3),
    });
  });

  test('those found by title come first, then by text, each once', () => {
    const item = (n: number): LauncherItem => ({
      id: padItemId(id(n)),
      source: 'pad',
      title: `Page ${n}`,
      actions: [],
    });
    const found = padMatches(
      [{ item: item(1), score: 0.9 }],
      [item(1), item(2), item(3)],
      2,
    );
    assert.deepEqual(
      found.map(({ item: { id: itemId }, score }) => [itemId, score]),
      [
        [padItemId(id(1)), 0.9],
        [padItemId(id(2)), PAD_TEXT_SCORE],
      ],
    );
  });
});
