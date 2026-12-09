// SPDX-License-Identifier: GPL-3.0-or-later
// Split Scroll Direction: the rules it gives the one input monitor, that it
// gives them only while it runs, and that it leaves nothing behind. The tap
// is a fake: no scrolling is changed and nothing is asked of the real Mac.
// How the tap carries the rules out is played through the C++ engine in
// tests/unit/inputEngine.test.ts.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  checkInputRules,
  emptyInputRules,
  type InputRules,
  rulesChange,
} from '../../../shared/input/rules';
import { SPLIT_SCROLL } from '../../../shared/tweaks/catalog';
import { splitScrollRules } from '../../../shared/tweaks/splitScroll';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import {
  STOPPED_WORKING,
  type TweakContext,
  Tweaks,
} from '../../../src/tweaks';
import {
  SPLIT_SCROLL_OWNER,
  splitScrollTweak,
} from '../../../src/tweaks/splitScroll';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'split-scroll-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  rules: InputRules | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess() {
    return true;
  }
  startInputTap(rules: string) {
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.rules) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
  }
  /** The scroll rules the tap holds now. */
  scrolling() {
    return this.rules?.scroll.rules ?? [];
  }
}

function setUp() {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const failures: unknown[] = [];
  const ctx: TweakContext = {
    options: () => ({}),
    failed: (error) => failures.push(error),
    input,
  };
  return { tap, input, ctx, failures, tweak: splitScrollTweak() };
}

describe('Split Scroll Direction’s rules', () => {
  const rules = splitScrollRules();

  test('turn round only a notched wheel, on both axes', () => {
    assert.ok(rules.length > 0);
    for (const rule of rules) {
      assert.equal(rule.continuous, false, rule.id);
      assert.equal(rule.change, 'invert', rule.id);
      assert.equal(rule.apps, undefined, rule.id);
    }
  });

  test('cover every set of modifiers once, as the tap matches them exactly', () => {
    const sets = rules.map((rule) => [...(rule.mods ?? [])].sort().join('+'));
    assert.equal(new Set(sets).size, 16);
    assert.ok(sets.includes(''));
    assert.ok(sets.includes('shift'));
    assert.ok(sets.includes('cmd+ctrl+opt+shift'));
    // Fn is left out, so the rules match whether or not it is held.
    assert.ok(rules.every((rule) => !rule.mods?.includes('fn')));
    assert.equal(new Set(rules.map((rule) => rule.id)).size, rules.length);
  });

  test('pass the checker, and need a tap that may change scrolling', () => {
    const checked = checkInputRules({
      ...emptyInputRules(),
      scroll: { rules },
    });
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
    assert.deepEqual(checked.value.scroll.rules, rules);
    assert.equal(rulesChange(checked.value), true);
  });
});

describe('Split Scroll Direction', () => {
  test('gives the monitor its rules as it starts, and takes them away as it stops', () => {
    const t = setUp();
    assert.equal(SPLIT_SCROLL.group, 'mouse');
    t.tweak.start(t.ctx);
    assert.deepEqual(
      t.tap.scrolling(),
      splitScrollRules().map((rule) => ({
        ...rule,
        id: `${SPLIT_SCROLL_OWNER}/${rule.id}`,
      })),
    );
    t.tweak.stop();
    assert.equal(t.tap.rules, null);
    // Stopping twice is harmless.
    t.tweak.stop();
    assert.deepEqual(t.failures, []);
  });

  test('leaves other features’ rules alone as it stops', () => {
    const t = setUp();
    t.input.set('other', {
      rules: { scroll: [{ id: 'watch', ms: 100 }] },
      match: () => {},
    });
    t.tweak.start(t.ctx);
    t.tweak.stop();
    assert.deepEqual(t.tap.scrolling(), [{ id: 'other/watch', ms: 100 }]);
  });

  test('refuses to start without an input monitor', () => {
    const t = setUp();
    assert.throws(
      () => t.tweak.start({ ...t.ctx, input: null }),
      /can’t change scrolling/,
    );
    t.tweak.stop();
  });

  test('refuses to take a wheel’s scrolling another feature changes, leaving that one’s', () => {
    const t = setUp();
    const theirs = { id: 'mine', continuous: false, change: 'drop' } as const;
    t.input.set('other', { rules: { scroll: [theirs] }, match: () => {} });
    assert.throws(() => t.tweak.start(t.ctx), /already changed by other/);
    assert.deepEqual(t.tap.scrolling(), [{ ...theirs, id: 'other/mine' }]);
    // A failed start leaves nothing of its own to take away.
    t.tweak.stop();
    assert.deepEqual(t.tap.scrolling(), [{ ...theirs, id: 'other/mine' }]);
  });
});

describe('Split Scroll Direction among the tweaks', () => {
  function tweaksWith(states: Map<TweakNeed, NeedState>) {
    const t = setUp();
    const tweaks = new Tweaks({
      file: path.join(root, String((files += 1)), 'tweaks.json'),
      need: (need) => states.get(need) ?? 'missing',
      macos: () => '15.0',
      input: t.input,
      log: () => {},
    });
    tweaks.add(t.tweak);
    return { ...t, tweaks };
  }
  const allowed = () =>
    new Map<TweakNeed, NeedState>([
      ['accessibility', 'granted'],
      ['input-monitoring', 'granted'],
    ]);

  test('is off until turned on', async () => {
    const t = tweaksWith(allowed());
    await t.tweaks.start();
    const [row] = await t.tweaks.list();
    assert.equal(row.id, 'split-scroll');
    assert.equal(row.on, false);
    assert.equal(row.running, false);
    assert.equal(t.tap.rules, null);
    await t.tweaks.stop();
  });

  test('doesn’t start without Input Monitoring or Accessibility, and says what is missing', async () => {
    for (const granted of [
      ['accessibility'],
      ['input-monitoring'],
      [],
    ] as TweakNeed[][]) {
      const states = new Map<TweakNeed, NeedState>(
        granted.map((need) => [need, 'granted']),
      );
      const t = tweaksWith(states);
      await t.tweaks.start();
      const row = await t.tweaks.set({ id: 'split-scroll', on: true });
      assert.equal(row.on, true);
      assert.equal(row.running, false);
      assert.equal(row.missing.length, 2 - granted.length);
      assert.equal(t.tap.rules, null);
      await t.tweaks.stop();
    }
  });

  test('runs once allowed, and turned off, scrolling is as macOS has it', async () => {
    const t = tweaksWith(allowed());
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: 'split-scroll', on: true });
    assert.equal(row.running, true);
    assert.equal(t.tap.scrolling().length, 16);
    await t.tweaks.set({ id: 'split-scroll', on: false });
    assert.equal(t.tap.rules, null);
  });

  test('a permission taken away stops it until it is back, and quitting stops it', async () => {
    const states = allowed();
    const t = tweaksWith(states);
    await t.tweaks.start();
    await t.tweaks.set({ id: 'split-scroll', on: true });
    states.set('input-monitoring', 'missing');
    await t.tweaks.sync();
    assert.equal(t.tap.rules, null);
    states.set('input-monitoring', 'granted');
    await t.tweaks.sync();
    assert.equal(t.tap.scrolling().length, 16);
    await t.tweaks.stop();
    assert.equal(t.tap.rules, null);
  });

  test('another feature changing the wheel’s scrolling turns it off, saying so', async () => {
    const t = tweaksWith(allowed());
    t.input.set('other', {
      rules: { scroll: [{ id: 'mine', mods: ['shift'], change: 'invert-x' }] },
      match: () => {},
    });
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: 'split-scroll', on: true });
    assert.equal(row.on, false);
    assert.equal(row.running, false);
    assert.equal(row.error, STOPPED_WORKING);
    assert.deepEqual(t.tap.scrolling(), [
      { id: 'other/mine', mods: ['shift'], change: 'invert-x' },
    ]);
    await t.tweaks.stop();
  });
});
