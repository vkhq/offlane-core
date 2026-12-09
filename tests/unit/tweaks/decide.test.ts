// SPDX-License-Identifier: GPL-3.0-or-later
// What Tweaks decides, as pure functions: macOS's version, what a tweak is
// missing, its settings, its file and what a caller asks for.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  atLeast,
  changeOptions,
  isTweakId,
  type KeptTweak,
  macosFromDarwin,
  missingNeeds,
  optionsOf,
  readTweakChange,
  readTweakFile,
  tooOld,
  tweakFile,
} from '../../../shared/tweaks/decide';
import { TWEAK_SPECS, CLIPBOARD_EXPIRY } from '../../../shared/tweaks/catalog';
import {
  needSettingsUrl,
  NEED_LABELS,
} from '../../../shared/tweaks/permissions';
import {
  TWEAK_GROUPS,
  TWEAK_NEEDS,
  type TweakSpec,
} from '../../../shared/tweaks/types';

const spec = (more: Partial<TweakSpec> = {}): TweakSpec => ({
  id: 'one',
  group: 'everyday',
  title: 'One',
  detail: 'Does one thing.',
  needs: [],
  ...more,
});

describe('macOS versions', () => {
  test('are read from Darwin’s release, macOS 26 coming after 15', () => {
    assert.equal(macosFromDarwin('23.4.0'), '14.4');
    assert.equal(macosFromDarwin('24.6.0'), '15.6');
    assert.equal(macosFromDarwin('25.1.0'), '26.1');
    assert.equal(macosFromDarwin('19.6.0'), null);
    assert.equal(macosFromDarwin('nonsense'), null);
  });

  test('compare by each number in turn', () => {
    assert.equal(atLeast('14.4', '14.4'), true);
    assert.equal(atLeast('14.10', '14.4'), true);
    assert.equal(atLeast('14', '14.4'), false);
    assert.equal(atLeast('26.0', '15.2'), true);
    assert.equal(atLeast('x', '14'), false);
  });

  test('a tweak for a newer macOS is refused with why; an unknown macOS isn’t held against it', () => {
    const newer = spec({ minMacOS: '14.4' });
    assert.equal(tooOld(newer, '14.2'), 'Needs macOS 14.4 or later.');
    assert.equal(tooOld(newer, '14.4'), undefined);
    assert.equal(tooOld(newer, null), undefined);
    assert.equal(tooOld(spec(), '11.0'), undefined);
  });
});

describe('what a tweak is missing', () => {
  test('is every need not granted, in its order, an unreadable one included', () => {
    const states = {
      accessibility: 'granted',
      'input-monitoring': 'missing',
      camera: 'unknown',
    } as const;
    assert.deepEqual(
      missingNeeds(['camera', 'accessibility', 'input-monitoring'], (need) =>
        need in states ? states[need as keyof typeof states] : 'missing',
      ),
      ['camera', 'input-monitoring'],
    );
    assert.deepEqual(
      missingNeeds([], () => 'missing'),
      [],
    );
  });
});

describe('a tweak’s settings', () => {
  test('are those kept that still hold, and defaults for the rest', () => {
    assert.deepEqual(optionsOf(CLIPBOARD_EXPIRY, undefined), {
      after: '5',
      onLock: false,
    });
    assert.deepEqual(
      optionsOf(CLIPBOARD_EXPIRY, { after: '15', onLock: true, gone: 1 }),
      { after: '15', onLock: true },
    );
    // A choice no longer offered, and a switch kept as text.
    assert.deepEqual(
      optionsOf(CLIPBOARD_EXPIRY, { after: '7', onLock: 'yes' }),
      {
        after: '5',
        onLock: false,
      },
    );
    assert.deepEqual(optionsOf(spec(), { any: true }), {});
  });

  test('change only as asked, and are refused whole otherwise', () => {
    const now = { after: '5', onLock: false };
    assert.deepEqual(changeOptions(CLIPBOARD_EXPIRY, now, { onLock: true }), {
      after: '5',
      onLock: true,
    });
    assert.throws(
      () => changeOptions(CLIPBOARD_EXPIRY, now, { after: '7' }),
      /can’t be that/,
    );
    assert.throws(
      () => changeOptions(CLIPBOARD_EXPIRY, now, { onLock: true, other: 'x' }),
      /no such setting/,
    );
    assert.throws(
      () => changeOptions(CLIPBOARD_EXPIRY, now, { onLock: 'yes' }),
      /can’t be that/,
    );
  });
});

describe('the file', () => {
  test('goes and comes back whole', () => {
    const kept = new Map<string, KeptTweak>([
      ['one', { on: true, options: { a: 'b' } }],
      ['two', { on: false, options: {} }],
    ]);
    assert.deepEqual(
      readTweakFile(JSON.parse(JSON.stringify(tweakFile(kept)))),
      kept,
    );
  });

  test('keeps only what is well formed; another version gives nothing', () => {
    assert.equal(readTweakFile(null).size, 0);
    assert.equal(readTweakFile([]).size, 0);
    assert.equal(
      readTweakFile({ v: 2, tweaks: { one: { on: true } } }).size,
      0,
    );
    assert.equal(readTweakFile({ v: 1, tweaks: [] }).size, 0);
    const read = readTweakFile({
      v: 1,
      tweaks: {
        good: { on: true },
        'Bad Name': { on: true },
        'no-switch': { on: 'yes' },
        'bad-options': { on: true, options: { n: 3 } },
        __proto__: { on: true },
      },
    });
    assert.deepEqual([...read.keys()].sort(), ['bad-options', 'good']);
    assert.deepEqual(read.get('good'), { on: true, options: {} });
    // Settings that aren't text or a switch are dropped, the tweak kept.
    assert.deepEqual(read.get('bad-options'), { on: true, options: {} });
  });
});

describe('what a caller asks', () => {
  test('is a name, on or off, and settings of text or switches', () => {
    assert.deepEqual(readTweakChange({ id: 'tidy-links', on: true }), {
      id: 'tidy-links',
      on: true,
    });
    assert.deepEqual(
      readTweakChange({ id: 'a', on: false, options: { x: '1', y: true } }),
      { id: 'a', on: false, options: { x: '1', y: true } },
    );
  });

  test('anything else is refused', () => {
    for (const raw of [
      null,
      'tidy-links',
      [],
      {},
      { id: 'tidy-links' },
      { id: 'tidy-links', on: 'yes' },
      { id: 'Tidy Links', on: true },
      { id: 'x'.repeat(65), on: true },
      { id: '../x', on: true },
      { id: 'a', on: true, extra: 1 },
      { id: 'a', on: true, options: [] },
      { id: 'a', on: true, options: { x: 1 } },
      { id: 'a', on: true, options: { x: 'y'.repeat(4001) } },
      {
        id: 'a',
        on: true,
        options: Object.fromEntries(
          Array.from({ length: 33 }, (_, i) => [`o${i}`, true]),
        ),
      },
    ]) {
      assert.throws(
        () => readTweakChange(raw),
        JSON.stringify(raw)?.slice(0, 60),
      );
    }
  });

  test('names are lower case words with hyphens', () => {
    assert.equal(isTweakId('hold-to-quit'), true);
    assert.equal(isTweakId('hold--quit'), false);
    assert.equal(isTweakId('-x'), false);
    assert.equal(isTweakId(3), false);
  });
});

describe('the tweaks there are', () => {
  test('each has a unique name, a known group and needs, a Title Case title and one sentence', () => {
    const ids = new Set<string>();
    const small = new Set([
      'a',
      'an',
      'the',
      'and',
      'or',
      'of',
      'to',
      'in',
      'on',
      'for',
      'by',
      'while',
    ]);
    for (const one of TWEAK_SPECS) {
      assert.ok(isTweakId(one.id), one.id);
      assert.ok(!ids.has(one.id), one.id);
      ids.add(one.id);
      assert.ok(TWEAK_GROUPS.includes(one.group), one.id);
      for (const need of one.needs) assert.ok(TWEAK_NEEDS.includes(need));
      for (const [i, word] of one.title.split(' ').entries()) {
        if (i > 0 && small.has(word)) continue;
        assert.match(word, /^[A-Z]/, `${one.id}: ${word}`);
      }
      assert.match(one.detail, /^[A-Z][^.]*\.$/, one.id);
      // Each has a settings default that its own check takes.
      assert.deepEqual(
        optionsOf(one, undefined),
        optionsOf(one, optionsOf(one, undefined)),
      );
    }
  });

  test('every need has a name and a place in System Settings', () => {
    for (const need of TWEAK_NEEDS) {
      assert.ok(NEED_LABELS[need]);
      assert.match(
        needSettingsUrl(need),
        /^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_\w+$/,
      );
    }
  });
});
