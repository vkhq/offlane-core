// SPDX-License-Identifier: GPL-3.0-or-later
// Scroll Shaping: the rules it gives the one input monitor for each of its
// settings, that it gives them only while it runs, that it leaves nothing
// behind, and that it can run alongside Split Scroll Direction. The tap is
// a fake: no scrolling is changed and nothing is asked of the real Mac. How
// the tap carries the rules out, glides included, is played through the C++
// engine in tests/unit/inputEngine.test.ts.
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
import type { FormValues } from '../../../shared/launcher/views';
import { optionsOf } from '../../../shared/tweaks/decide';
import { SCROLL_SHAPING, TWEAK_SPECS } from '../../../shared/tweaks/catalog';
import {
  GLIDE_MS,
  GLIDE_MS_CHOICES,
  GLIDE_POINTS_PER_LINE,
  NOTCH_LINES,
  NOTCH_LINES_CHOICES,
  readScrollShaping,
  scrollShapingRules,
} from '../../../shared/tweaks/scrollShaping';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import {
  STOPPED_WORKING,
  type TweakContext,
  Tweaks,
} from '../../../src/tweaks';
import {
  SCROLL_SHAPING_OWNER,
  scrollShapingTweak,
} from '../../../src/tweaks/scrollShaping';
import { splitScrollTweak } from '../../../src/tweaks/splitScroll';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'scroll-shaping-')));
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
  /** Those of one feature. */
  of(owner: string) {
    return this.scrolling().filter((rule) => rule.id.startsWith(`${owner}/`));
  }
}

function setUp(options: Record<string, string> = {}) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const failures: unknown[] = [];
  const ctx: TweakContext = {
    options: () => options,
    failed: (error) => failures.push(error),
    input,
  };
  return { tap, input, ctx, failures, tweak: scrollShapingTweak() };
}

describe('Scroll Shaping’s settings', () => {
  test('start smooth, three lines a notch, gliding for 200 ms', () => {
    assert.deepEqual(readScrollShaping(optionsOf(SCROLL_SHAPING, {})), {
      style: 'smooth',
      lines: NOTCH_LINES,
      glideMs: GLIDE_MS,
    });
  });

  test('take only what is offered, and what they start at for anything else', () => {
    assert.deepEqual(
      readScrollShaping({ style: 'even', lines: '8', glideMs: '300' }),
      { style: 'even', lines: 8, glideMs: 300 },
    );
    const bad: FormValues[] = [
      { style: 'wobbly', lines: '7', glideMs: '100' },
      { style: true, lines: '-3', glideMs: '1e3' },
      { lines: '3.5', glideMs: '' },
    ];
    for (const values of bad) {
      assert.deepEqual(readScrollShaping(values), {
        style: 'smooth',
        lines: NOTCH_LINES,
        glideMs: GLIDE_MS,
      });
    }
  });
});

describe('Scroll Shaping’s rules', () => {
  test('shape only a notched wheel, with every set of modifiers once', () => {
    for (const style of ['even', 'smooth']) {
      const rules = scrollShapingRules({ style });
      assert.equal(rules.length, 16);
      const sets = rules.map((rule) => [...(rule.mods ?? [])].sort().join('+'));
      assert.equal(new Set(sets).size, 16);
      assert.equal(new Set(rules.map((rule) => rule.id)).size, 16);
      for (const rule of rules) {
        assert.equal(rule.continuous, false, rule.id);
        assert.equal(rule.apps, undefined, rule.id);
        assert.ok(!rule.mods?.includes('fn'), rule.id);
      }
    }
  });

  test('Even Steps: every notch the lines chosen, with anything held', () => {
    const rules = scrollShapingRules({ style: 'even', lines: '5' });
    for (const rule of rules) {
      assert.deepEqual(
        { change: rule.change, lines: rule.lines },
        { change: 'even', lines: 5 },
      );
    }
  });

  test('Smooth: a glide with nothing held, and even steps with a modifier', () => {
    const rules = scrollShapingRules({
      style: 'smooth',
      lines: '6',
      glideMs: '120',
    });
    const [bare, ...held] = rules;
    assert.deepEqual(bare, {
      id: 'wheel',
      continuous: false,
      change: 'smooth',
      points: 6 * GLIDE_POINTS_PER_LINE,
      glideMs: 120,
    });
    for (const rule of held) {
      assert.ok(rule.mods && rule.mods.length > 0, rule.id);
      assert.deepEqual(
        { change: rule.change, lines: rule.lines },
        { change: 'even', lines: 6 },
      );
    }
  });

  test('pass the checker for every setting offered, and need a tap that may change scrolling', () => {
    for (const style of ['even', 'smooth']) {
      for (const lines of NOTCH_LINES_CHOICES) {
        for (const glideMs of GLIDE_MS_CHOICES) {
          const rules = scrollShapingRules({
            style,
            lines: String(lines),
            glideMs: String(glideMs),
          });
          const checked = checkInputRules({
            ...emptyInputRules(),
            scroll: { rules },
          });
          assert.ok(checked.ok, checked.ok ? '' : checked.error);
          assert.deepEqual(checked.value.scroll.rules, rules);
          assert.equal(rulesChange(checked.value), true);
        }
      }
    }
  });
});

describe('Scroll Shaping', () => {
  test('is a mouse tweak, listed, that needs Input Monitoring and Accessibility', () => {
    assert.ok(TWEAK_SPECS.includes(SCROLL_SHAPING));
    assert.equal(SCROLL_SHAPING.group, 'mouse');
    assert.deepEqual(SCROLL_SHAPING.needs, [
      'input-monitoring',
      'accessibility',
    ]);
  });

  test('gives the monitor its rules as it starts, and takes them away as it stops', () => {
    const t = setUp({ style: 'even', lines: '2' });
    t.tweak.start(t.ctx);
    assert.deepEqual(
      t.tap.scrolling(),
      scrollShapingRules({ style: 'even', lines: '2' }).map((rule) => ({
        ...rule,
        id: `${SCROLL_SHAPING_OWNER}/${rule.id}`,
      })),
    );
    t.tweak.stop();
    assert.equal(t.tap.rules, null);
    // Stopping twice is harmless.
    t.tweak.stop();
    assert.deepEqual(t.failures, []);
  });

  test('refuses to start without an input monitor', () => {
    const t = setUp();
    assert.throws(
      () => t.tweak.start({ ...t.ctx, input: null }),
      /can’t change scrolling/,
    );
    t.tweak.stop();
  });

  test('refuses to shape a wheel another feature shapes, leaving that one’s', () => {
    const t = setUp();
    const theirs = {
      id: 'mine',
      continuous: false,
      change: 'even',
      lines: 1,
    } as const;
    t.input.set('other', { rules: { scroll: [theirs] }, match: () => {} });
    assert.throws(() => t.tweak.start(t.ctx), /already changed by other/);
    assert.deepEqual(t.tap.scrolling(), [{ ...theirs, id: 'other/mine' }]);
    // A failed start leaves nothing of its own to take away.
    t.tweak.stop();
    assert.deepEqual(t.tap.scrolling(), [{ ...theirs, id: 'other/mine' }]);
  });

  test('runs alongside Split Scroll Direction, and each takes only its own away', () => {
    const t = setUp();
    const split = splitScrollTweak();
    split.start(t.ctx);
    t.tweak.start(t.ctx);
    assert.equal(t.tap.of('split-scroll').length, 16);
    assert.equal(t.tap.of(SCROLL_SHAPING_OWNER).length, 16);
    t.tweak.stop();
    assert.equal(t.tap.of('split-scroll').length, 16);
    assert.equal(t.tap.of(SCROLL_SHAPING_OWNER).length, 0);
    split.stop();
    assert.equal(t.tap.rules, null);
    assert.deepEqual(t.failures, []);
  });
});

describe('Scroll Shaping among the tweaks', () => {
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
    assert.equal(row.id, 'scroll-shaping');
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
      const row = await t.tweaks.set({ id: 'scroll-shaping', on: true });
      assert.equal(row.on, true);
      assert.equal(row.running, false);
      assert.equal(row.missing.length, 2 - granted.length);
      assert.equal(t.tap.rules, null);
      await t.tweaks.stop();
    }
  });

  test('runs once allowed, takes new settings at once, and turned off, scrolling is as macOS has it', async () => {
    const t = tweaksWith(allowed());
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: 'scroll-shaping', on: true });
    assert.equal(row.running, true);
    assert.equal(t.tap.scrolling()[0].change, 'smooth');
    const changed = await t.tweaks.set({
      id: 'scroll-shaping',
      on: true,
      options: { style: 'even', lines: '4' },
    });
    assert.equal(changed.running, true);
    assert.ok(
      t.tap
        .scrolling()
        .every((rule) => rule.change === 'even' && rule.lines === 4),
    );
    await t.tweaks.set({ id: 'scroll-shaping', on: false });
    assert.equal(t.tap.rules, null);
  });

  test('a permission taken away stops it until it is back, and quitting stops it', async () => {
    const states = allowed();
    const t = tweaksWith(states);
    await t.tweaks.start();
    await t.tweaks.set({ id: 'scroll-shaping', on: true });
    states.set('accessibility', 'missing');
    await t.tweaks.sync();
    assert.equal(t.tap.rules, null);
    states.set('accessibility', 'granted');
    await t.tweaks.sync();
    assert.equal(t.tap.scrolling().length, 16);
    await t.tweaks.stop();
    assert.equal(t.tap.rules, null);
  });

  test('another feature shaping the wheel turns it off, saying so', async () => {
    const t = tweaksWith(allowed());
    t.input.set('other', {
      rules: {
        scroll: [
          {
            id: 'mine',
            continuous: false,
            mods: ['cmd'],
            change: 'smooth',
            points: 10,
            glideMs: 150,
          },
        ],
      },
      match: () => {},
    });
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: 'scroll-shaping', on: true });
    assert.equal(row.on, false);
    assert.equal(row.running, false);
    assert.equal(row.error, STOPPED_WORKING);
    assert.equal(t.tap.of(SCROLL_SHAPING_OWNER).length, 0);
    assert.equal(t.tap.of('other').length, 1);
    await t.tweaks.stop();
  });
});
