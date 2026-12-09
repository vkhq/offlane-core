// SPDX-License-Identifier: GPL-3.0-or-later
// What an overlay may hold, as the service checks it before asking its
// screen for one, and what a press on one may mean: anything not an overlay
// is refused whole, nothing is kept that isn't named, and a press is taken
// only where the overlay takes clicks, on a row it lists.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  LOCK_UNLOCK_ID,
  MAX_OVERLAY_ITEMS,
  MAX_OVERLAY_MS,
  MIN_OVERLAY_MS,
  OVERLAY_REQUESTS,
  overlayIdOf,
  overlayOf,
  overlayPress,
  type OverlayView,
} from '../../shared/launcher/overlay';

const hud: OverlayView = {
  type: 'overlay',
  id: 'note',
  place: { at: 'pointer' },
  content: { kind: 'hud', title: 'Copied #e5432a', tone: 'done' },
  clickThrough: true,
  ms: 1500,
};

const list: OverlayView = {
  type: 'overlay',
  id: 'pick',
  place: { at: 'centre' },
  content: {
    kind: 'list',
    items: [
      { id: 'a', title: 'First' },
      { id: 'b', title: 'Second', detail: 'More' },
    ],
    selectedId: 'a',
  },
  clickThrough: false,
};

describe('the messages', () => {
  test('are those the app’s screen reads', () => {
    assert.deepEqual(OVERLAY_REQUESTS, {
      show: 'overlay',
      hide: 'overlayHide',
      pressed: 'launcher.overlayPressed',
      input: 'launcher.overlayInput',
    });
  });
});

describe('an overlay', () => {
  test('of each kind is taken as it is', () => {
    assert.deepEqual(overlayOf(hud), hud);
    assert.deepEqual(overlayOf(list), list);
    const frame: OverlayView = {
      type: 'overlay',
      id: 'where',
      place: { frame: { x: -1440, y: 0, width: 720, height: 900 } },
      content: { kind: 'frame' },
      clickThrough: true,
    };
    assert.deepEqual(overlayOf(frame), frame);
  });

  test('keeps nothing that isn’t named', () => {
    const extra = {
      ...hud,
      script: 'alert(1)',
      content: { ...hud.content, html: '<b>x</b>' },
      place: { at: 'pointer', frame: undefined, also: 1 },
    };
    assert.deepEqual(overlayOf(extra), hud);
  });

  test('has its time kept within bounds, and its frame in whole points', () => {
    assert.equal(overlayOf({ ...hud, ms: 1 })?.ms, MIN_OVERLAY_MS);
    assert.equal(overlayOf({ ...hud, ms: 1e9 })?.ms, MAX_OVERLAY_MS);
    assert.equal(overlayOf({ ...hud, ms: 1234.6 })?.ms, 1235);
    const placed = overlayOf({
      ...hud,
      place: { frame: { x: 10.4, y: 20.6, width: 99.5, height: 40.2 } },
    });
    assert.deepEqual(placed?.place, {
      frame: { x: 10, y: 21, width: 100, height: 40 },
    });
    const progress = overlayOf({
      ...hud,
      content: { kind: 'hud', title: 'x', progress: 140 },
    });
    assert.deepEqual(progress?.content, {
      kind: 'hud',
      title: 'x',
      progress: 100,
    });
  });

  const refused: [string, unknown][] = [
    ['nothing', null],
    ['a list of them', [hud]],
    ['another type', { ...hud, type: 'list' }],
    ['no id', { ...hud, id: '' }],
    ['a long id', { ...hud, id: 'x'.repeat(65) }],
    ['clicks not said', { ...hud, clickThrough: 'yes' }],
    ['no place', { ...hud, place: undefined }],
    ['a place not named', { ...hud, place: { at: 'corner' } }],
    [
      'a frame of no size',
      { ...hud, place: { frame: { x: 0, y: 0, width: 0, height: 10 } } },
    ],
    [
      'a frame too far',
      { ...hud, place: { frame: { x: 1e6, y: 0, width: 10, height: 10 } } },
    ],
    [
      'a frame not of numbers',
      { ...hud, place: { frame: { x: '0', y: 0, width: 10, height: 10 } } },
    ],
    ['an outline at a named place', { ...hud, content: { kind: 'frame' } }],
    ['a note with no title', { ...hud, content: { kind: 'hud', title: '' } }],
    [
      'a note too long',
      { ...hud, content: { kind: 'hud', title: 'x'.repeat(201) } },
    ],
    [
      'a tone not named',
      { ...hud, content: { kind: 'hud', title: 'x', tone: 'red' } },
    ],
    [
      'progress not a number',
      { ...hud, content: { kind: 'hud', title: 'x', progress: Number.NaN } },
    ],
    ['a kind not named', { ...hud, content: { kind: 'web' } }],
    ['an empty list', { ...list, content: { kind: 'list', items: [] } }],
    [
      'a list too long',
      {
        ...list,
        content: {
          kind: 'list',
          items: Array.from({ length: MAX_OVERLAY_ITEMS + 1 }, (_, at) => ({
            id: `r${at}`,
            title: 'Row',
          })),
        },
      },
    ],
    [
      'a row twice',
      {
        ...list,
        content: {
          kind: 'list',
          items: [
            { id: 'a', title: 'One' },
            { id: 'a', title: 'Two' },
          ],
        },
      },
    ],
    [
      'a selected row not listed',
      {
        ...list,
        content: {
          kind: 'list',
          items: [{ id: 'a', title: 'One' }],
          selectedId: 'z',
        },
      },
    ],
    ['a time not a number', { ...hud, ms: '1000' }],
    ['a time not finite', { ...hud, ms: Number.POSITIVE_INFINITY }],
  ];
  for (const [what, value] of refused) {
    test(`is refused whole: ${what}`, () => {
      assert.equal(overlayOf(value), null);
    });
  }
});

describe('a press on an overlay', () => {
  test('on a row it lists, or anywhere else, is taken', () => {
    assert.equal(overlayPress(list, 'b'), 'b');
    assert.equal(overlayPress(list, null), null);
  });

  test('is refused where clicks go through', () => {
    assert.equal(overlayPress(hud, null), undefined);
    assert.equal(overlayPress({ ...list, clickThrough: true }, 'a'), undefined);
  });

  test('is refused on a row it doesn’t list, or that isn’t a row', () => {
    assert.equal(overlayPress(list, 'z'), undefined);
    assert.equal(overlayPress(list, 5), undefined);
    assert.equal(overlayPress(list, ''), undefined);
    assert.equal(overlayPress(list, undefined), undefined);
    assert.equal(overlayPress({ ...hud, clickThrough: false }, 'a'), undefined);
  });

  test('names an overlay or a row by a short id only', () => {
    assert.equal(overlayIdOf('pick'), 'pick');
    assert.equal(overlayIdOf(''), null);
    assert.equal(overlayIdOf('x'.repeat(65)), null);
    assert.equal(overlayIdOf(3), null);
  });
});

describe('a grid', () => {
  const grid: OverlayView = {
    type: 'overlay',
    id: 'window-grid',
    place: { frame: { x: 0, y: 25, width: 1440, height: 805 } },
    content: {
      kind: 'grid',
      columns: 6,
      rows: 4,
      selected: { column: 4, row: 2, columns: 2, rows: 2 },
      title: 'Drag across the cells',
    },
    clickThrough: false,
  };
  const withContent = (content: Record<string, unknown>) => ({
    ...grid,
    content: { ...grid.content, ...content },
  });

  test('is taken as it is, with nothing kept that isn’t named', () => {
    assert.deepEqual(overlayOf(grid), grid);
    assert.deepEqual(
      overlayOf(
        withContent({
          html: '<b>x</b>',
          selected: { column: 4, row: 2, columns: 2, rows: 2, extra: 1 },
        }),
      ),
      grid,
    );
  });

  test('is over a frame, takes the pointer, and stays until told to go', () => {
    assert.equal(overlayOf({ ...grid, place: { at: 'centre' } }), null);
    assert.equal(overlayOf({ ...grid, clickThrough: true }), null);
    assert.equal(overlayOf({ ...grid, ms: 5000 }), null);
  });

  test('has a size within bounds, and covers cells on it', () => {
    for (const bad of [
      { columns: 1 },
      { rows: 13 },
      { columns: 2.5 },
      { title: '' },
      { title: 'x'.repeat(201) },
      { selected: null },
      { selected: { column: 5, row: 0, columns: 2, rows: 1 } },
      { selected: { column: 0, row: 3, columns: 1, rows: 2 } },
      { selected: { column: 0, row: 0, columns: 0, rows: 1 } },
      { selected: { column: -1, row: 0, columns: 1, rows: 1 } },
      { selected: { column: 0, row: 0, columns: 1 } },
      { selected: { column: '0', row: 0, columns: 1, rows: 1 } },
    ]) {
      assert.equal(overlayOf(withContent(bad)), null, JSON.stringify(bad));
    }
  });

  test('takes no press: what is done on it comes as input', () => {
    assert.equal(overlayPress(grid, null), undefined);
    assert.equal(overlayPress(grid, 'a'), undefined);
  });
});

describe('a lock overlay', () => {
  const lock: OverlayView = {
    type: 'overlay',
    id: 'wipe-down-lock',
    place: { at: 'centre' },
    content: {
      kind: 'lock',
      title: 'Keyboard Locked',
      detail: 'Wipe it clean.',
      until: 1_700_000_120_000,
    },
    clickThrough: false,
  };

  test('is taken as it is', () => {
    assert.deepEqual(overlayOf(lock), lock);
  });

  test('covers the displays, takes clicks for its button, and stays until it ends', () => {
    for (const bad of [
      { ...lock, place: { at: 'pointer' } },
      { ...lock, place: { frame: { x: 0, y: 0, width: 10, height: 10 } } },
      { ...lock, clickThrough: true },
      { ...lock, ms: 5000 },
      { ...lock, content: { ...lock.content, title: '' } },
      { ...lock, content: { ...lock.content, until: Number.NaN } },
      { ...lock, content: { ...lock.content, until: -1 } },
      { ...lock, content: { kind: 'lock', title: 'Keyboard Locked' } },
    ]) {
      assert.equal(overlayOf(bad), null, JSON.stringify(bad));
    }
  });

  test('a press is taken only on its Unlock button', () => {
    assert.equal(overlayPress(lock, LOCK_UNLOCK_ID), LOCK_UNLOCK_ID);
    assert.equal(overlayPress(lock, null), undefined);
    assert.equal(overlayPress(lock, 'other'), undefined);
    assert.equal(overlayPress(lock, 7), undefined);
  });
});

describe('a strip of windows', () => {
  const strip: OverlayView = {
    type: 'overlay',
    id: 'window-cycler',
    place: { at: 'centre' },
    content: {
      kind: 'windows',
      items: [
        { id: 'window-1', title: 'Docs', detail: 'Safari', image: 'k:1' },
        { id: 'window-2', title: 'Notes' },
      ],
      selectedId: 'window-2',
      pictures: true,
    },
    clickThrough: false,
    ms: 60_000,
  };

  test('is taken as it is, with nothing kept that isn’t named', () => {
    assert.deepEqual(overlayOf(strip), strip);
    const extra = structuredClone(strip) as unknown as {
      content: { items: Record<string, unknown>[] };
    };
    extra.content.items[0].picture = 'data:image/png;base64,AAAA';
    assert.deepEqual(overlayOf(extra), strip);
  });

  test('always has one of its windows selected, and says what its images are', () => {
    const content = strip.content as Extract<
      OverlayView['content'],
      { kind: 'windows' }
    >;
    for (const bad of [
      { ...content, selectedId: 'window-9' },
      { ...content, selectedId: undefined },
      { ...content, pictures: 'yes' },
      { ...content, items: [] },
      {
        ...content,
        items: Array.from({ length: MAX_OVERLAY_ITEMS + 1 }, (_, i) => ({
          id: `window-${i}`,
          title: 'A',
        })),
      },
      { ...content, items: [content.items[0], content.items[0]] },
      { ...content, items: [{ id: 'window-1', title: '' }] },
      { ...content, items: [{ ...content.items[0], image: '' }] },
      { ...content, items: [{ ...content.items[0], image: 'a\nb' }] },
      { ...content, items: [{ ...content.items[0], image: 'x'.repeat(301) }] },
    ]) {
      assert.equal(
        overlayOf({ ...strip, content: bad }),
        null,
        JSON.stringify(bad).slice(0, 80),
      );
    }
  });

  test('a press is taken on a window it shows, or anywhere else', () => {
    assert.equal(overlayPress(strip, 'window-1'), 'window-1');
    assert.equal(overlayPress(strip, null), null);
    assert.equal(overlayPress(strip, 'window-9'), undefined);
    assert.equal(
      overlayPress({ ...strip, clickThrough: true }, 'window-1'),
      undefined,
    );
  });
});
