// SPDX-License-Identifier: GPL-3.0-or-later
// How the launcher's panel behaves as Settings › Launcher says: the display
// it shows on, keeping its place, Escape, its size, and Slim Start.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type Display,
  displayFor,
  ESCAPE_KEY,
  escapeDoes,
  INTERFACE_SCALE,
  INTERFACE_SIZES,
  isEscapeKey,
  isInterfaceSize,
  isReturnAfter,
  isShowOn,
  RETURN_AFTER,
  returnsToSearch,
  scaled,
  SHOW_ON,
  showsSlim,
} from '../../shared/launcher/panel';

describe('the display the panel shows on', () => {
  // A laptop's display, with a larger one to its right and one above it.
  const laptop: Display & { name: string } = {
    name: 'laptop',
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    primary: true,
  };
  const desk = {
    name: 'desk',
    bounds: { x: 1512, y: -200, width: 2560, height: 1440 },
  };
  const above = {
    name: 'above',
    bounds: { x: 0, y: -1080, width: 1512, height: 1080 },
  };
  const all = [laptop, desk, above];
  const on = (...args: Parameters<typeof displayFor>) =>
    (displayFor(...args) as { name: string } | null)?.name;

  test('the pointer’s: the one it is in', () => {
    assert.equal(on('cursor', all, { cursor: { x: 10, y: 10 } }), 'laptop');
    assert.equal(on('cursor', all, { cursor: { x: 2000, y: 500 } }), 'desk');
    assert.equal(on('cursor', all, { cursor: { x: 700, y: -500 } }), 'above');
    // The right-hand edge belongs to the next display, not to both.
    assert.equal(on('cursor', all, { cursor: { x: 1512, y: 0 } }), 'desk');
  });

  test('a pointer on no display counts as on the nearest', () => {
    assert.equal(on('cursor', all, { cursor: { x: -40, y: 500 } }), 'laptop');
    assert.equal(on('cursor', all, { cursor: { x: 5000, y: 0 } }), 'desk');
    assert.equal(on('cursor', all, { cursor: { x: 100, y: 3000 } }), 'laptop');
  });

  test('the main one, wherever the pointer and the front window are', () => {
    assert.equal(
      on('main', all, {
        cursor: { x: 2000, y: 500 },
        frontWindow: { x: 1600, y: 0, width: 800, height: 600 },
      }),
      'laptop',
    );
    // With none marked as main, the first listed is taken for it.
    assert.equal(
      on('main', [desk, above], { cursor: { x: 0, y: -500 } }),
      'desk',
    );
  });

  test('the front window’s: the one most of it is on', () => {
    const cursor = { x: 10, y: 10 };
    assert.equal(
      on('key-window', all, {
        cursor,
        frontWindow: { x: 1600, y: 0, width: 800, height: 600 },
      }),
      'desk',
    );
    // Straddling two: 300 points on the laptop, 700 on the desk display.
    assert.equal(
      on('key-window', all, {
        cursor,
        frontWindow: { x: 1212, y: 100, width: 1000, height: 600 },
      }),
      'desk',
    );
    assert.equal(
      on('key-window', all, {
        cursor,
        frontWindow: { x: 912, y: 100, width: 1000, height: 600 },
      }),
      'laptop',
    );
  });

  test('with no front window known, or one off every display, the pointer’s', () => {
    const cursor = { x: 2000, y: 500 };
    assert.equal(on('key-window', all, { cursor }), 'desk');
    assert.equal(on('key-window', all, { cursor, frontWindow: null }), 'desk');
    assert.equal(
      on('key-window', all, {
        cursor,
        frontWindow: { x: 9000, y: 9000, width: 400, height: 300 },
      }),
      'desk',
    );
    // A window with no size is on none.
    assert.equal(
      on('key-window', all, {
        cursor,
        frontWindow: { x: 10, y: 10, width: 0, height: 0 },
      }),
      'desk',
    );
  });

  test('no display at all gives none, and one gives that one', () => {
    assert.equal(displayFor('cursor', [], { cursor: { x: 0, y: 0 } }), null);
    for (const showOn of SHOW_ON) {
      assert.equal(on(showOn, [desk], { cursor: { x: 0, y: 0 } }), 'desk');
    }
  });

  test('only the three choices are choices', () => {
    assert.deepEqual([...SHOW_ON], ['cursor', 'main', 'key-window']);
    for (const bad of ['primary', 'Cursor', '', 0, null, undefined, ['main']]) {
      assert.equal(isShowOn(bad), false, String(bad));
    }
  });
});

describe('keeping its place while hidden', () => {
  test('at once: it is always back at main search', () => {
    assert.equal(returnsToSearch(0, 0), true);
    assert.equal(returnsToSearch(0, 1), true);
    assert.equal(returnsToSearch(0, 60_000), true);
  });

  test('after 30 or 90 seconds: kept until then, not from then on', () => {
    assert.equal(returnsToSearch(30, 0), false);
    assert.equal(returnsToSearch(30, 29_999), false);
    assert.equal(returnsToSearch(30, 30_000), true);
    assert.equal(returnsToSearch(90, 30_000), false);
    assert.equal(returnsToSearch(90, 89_999), false);
    assert.equal(returnsToSearch(90, 90_000), true);
    assert.equal(returnsToSearch(90, 24 * 60 * 60 * 1000), true);
  });

  test('never: kept however long it was hidden', () => {
    assert.equal(returnsToSearch('never', 0), false);
    assert.equal(returnsToSearch('never', 7 * 24 * 60 * 60 * 1000), false);
  });

  test('a clock that went backwards, or says nothing, loses the place', () => {
    assert.equal(returnsToSearch(30, -1), true);
    assert.equal(returnsToSearch(90, Number.NaN), true);
  });

  test('only the four choices are choices', () => {
    assert.deepEqual([...RETURN_AFTER], [0, 30, 90, 'never']);
    for (const bad of [60, '30', -30, 'Never', null, undefined, true]) {
      assert.equal(isReturnAfter(bad), false, String(bad));
    }
  });
});

describe('Escape', () => {
  test('clear first: what is typed goes, then the panel', () => {
    assert.equal(escapeDoes('clear-first', { query: 'saf' }), 'clear');
    assert.equal(escapeDoes('clear-first', { query: '' }), 'hide');
    // A space is something typed.
    assert.equal(escapeDoes('clear-first', { query: ' ' }), 'clear');
  });

  test('close: the panel hides whatever is typed', () => {
    assert.equal(escapeDoes('close', { query: 'saf' }), 'hide');
    assert.equal(escapeDoes('close', { query: '' }), 'hide');
    assert.equal(escapeDoes('close', { query: 'saf', held: true }), 'hide');
  });

  test('the actions menu closes first, either way', () => {
    for (const setting of ESCAPE_KEY) {
      assert.equal(
        escapeDoes(setting, { query: 'saf', menuOpen: true, views: 2 }),
        'close-menu',
        setting,
      );
    }
  });

  test('in a view: its filter is cleared first, or it is left at once', () => {
    assert.equal(
      escapeDoes('clear-first', { query: 'tea', views: 1 }),
      'clear',
    );
    assert.equal(escapeDoes('clear-first', { query: '', views: 1 }), 'pop');
    assert.equal(escapeDoes('close', { query: 'tea', views: 1 }), 'pop');
    assert.equal(escapeDoes('close', { query: '', views: 2 }), 'pop');
  });

  test('with something held and nothing typed, it is let go of before the panel hides', () => {
    assert.equal(
      escapeDoes('clear-first', { query: '', held: true }),
      'release',
    );
    assert.equal(
      escapeDoes('clear-first', { query: 'trim', held: true }),
      'clear',
    );
  });

  test('only the two choices are choices', () => {
    for (const bad of ['clear', 'hide', '', 1, null, undefined]) {
      assert.equal(isEscapeKey(bad), false, String(bad));
    }
  });
});

describe('the interface’s size', () => {
  test('each size is a scale, the default being 1', () => {
    assert.deepEqual([...INTERFACE_SIZES], ['small', 'default', 'large']);
    assert.equal(INTERFACE_SCALE.default, 1);
    assert.ok(INTERFACE_SCALE.small < 1);
    assert.ok(INTERFACE_SCALE.large > 1);
  });

  test('lengths are scaled to whole points', () => {
    assert.equal(scaled(40, 'default'), 40);
    assert.equal(scaled(40, 'small'), 36);
    assert.equal(scaled(40, 'large'), 46);
    assert.equal(scaled(13, 'small'), 12);
    assert.equal(scaled(13, 'large'), 15);
    assert.equal(scaled(0, 'large'), 0);
  });

  test('only the three choices are choices', () => {
    for (const bad of ['medium', 'Large', 1, null, undefined]) {
      assert.equal(isInterfaceSize(bad), false, String(bad));
    }
  });
});

describe('Slim Start', () => {
  test('off: the panel is never slim', () => {
    assert.equal(showsSlim(false, { query: '' }), false);
  });

  test('on: only the search field shows until something is typed', () => {
    assert.equal(showsSlim(true, { query: '' }), true);
    assert.equal(showsSlim(true, { query: 's' }), false);
    assert.equal(showsSlim(true, { query: ' ' }), false);
    // Emptied again, it is slim again: it depends on nothing but what is.
    assert.equal(showsSlim(true, { query: '' }), true);
  });

  test('never slim while there is something to see', () => {
    assert.equal(showsSlim(true, { query: '', held: true }), false);
    assert.equal(showsSlim(true, { query: '', views: 1 }), false);
    assert.equal(showsSlim(true, { query: '', walkthrough: true }), false);
    assert.equal(showsSlim(true, { query: '', runs: true }), false);
    assert.equal(showsSlim(true, { query: '', note: true }), false);
    assert.equal(
      showsSlim(true, {
        query: '',
        held: false,
        views: 0,
        walkthrough: false,
        runs: false,
        note: false,
      }),
      true,
    );
  });
});
