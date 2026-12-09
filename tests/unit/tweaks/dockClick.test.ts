// SPDX-License-Identifier: GPL-3.0-or-later
// Dock Click Hides: its rule, what a kept press and its release come to,
// and the tweak as it runs with the one input monitor. The tap and the
// native part are fakes: no click is kept, no app is hidden, and nothing is
// asked of the real Mac.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  checkInputRules,
  emptyInputRules,
  type InputRules,
  mergeRules,
} from '../../../shared/input/rules';
import { DOCK_CLICK_HIDES, TWEAK_SPECS } from '../../../shared/tweaks/catalog';
import { optionsOf } from '../../../shared/tweaks/decide';
import {
  DOCK_CLICK_HOLD_MS,
  DOCK_CLICK_SLOP,
  DOCK_ICON_RULE_ID,
  dockClickStep,
  dockIconRule,
  type DockPress,
} from '../../../shared/tweaks/dockClick';
import { greenButtonRule } from '../../../shared/tweaks/fillScreen';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import type { FrontApp } from '../../../src/native/launcher';
import { type TweakContext, Tweaks } from '../../../src/tweaks';
import {
  DOCK_CLICK_OWNER,
  type DockClickNative,
  dockClickTweak,
} from '../../../src/tweaks/dockClick';
import { FILL_SCREEN_OWNER } from '../../../src/tweaks/fillScreen';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dock-click-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

const SAFARI = 'com.apple.Safari';

const press = (more: Partial<DockPress> = {}): DockPress => ({
  x: 700,
  y: 880,
  at: 1000,
  app: SAFARI,
  ...more,
});

describe('the rule', () => {
  test('keeps only a plain left click on the front app’s Dock icon', () => {
    const rule = dockIconRule();
    assert.deepEqual(rule, {
      id: DOCK_ICON_RULE_ID,
      button: 0,
      drop: true,
      target: 'front-app-dock-icon',
    });
    // No modifier is named: ⌥-click, and any other, goes through.
    assert.equal(rule.mods, undefined);
    const checked = checkInputRules({
      ...emptyInputRules(),
      mouse: { buttons: [rule], drags: [] },
    });
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
  });

  test('the target needs drop', () => {
    const checked = checkInputRules({
      ...emptyInputRules(),
      mouse: {
        buttons: [{ id: 'd', button: 0, target: 'front-app-dock-icon' }],
        drags: [],
      },
    });
    assert.equal(checked.ok, false);
  });

  test('beside the green button it is fine; another keeping the same press is refused', () => {
    const mine = { buttons: [dockIconRule()] };
    const merged = (other: Parameters<typeof mergeRules>[0]) =>
      mergeRules(new Map([[DOCK_CLICK_OWNER, mine], ...other]));
    assert.equal(
      merged(new Map([[FILL_SCREEN_OWNER, { buttons: [greenButtonRule()] }]]))
        .ok,
      true,
    );
    assert.equal(
      merged(new Map([['other', { buttons: [dockIconRule()] }]])).ok,
      false,
    );
  });
});

describe('a press and its release', () => {
  const front = { pid: 42, bundleId: SAFARI };

  test('a click hides the app in front', () => {
    assert.deepEqual(
      dockClickStep(press(), press({ at: 1080, x: 701 }), front),
      { do: 'hide', pid: 42 },
    );
    // Bundle ids are compared whatever their case.
    assert.deepEqual(
      dockClickStep(press(), press({ at: 1080 }), {
        pid: 42,
        bundleId: 'com.apple.safari',
      }),
      { do: 'hide', pid: 42 },
    );
  });

  test('let go of a little way off, it is still a click', () => {
    const up = press({ x: 700 + DOCK_CLICK_SLOP, at: 1050 });
    assert.equal(dockClickStep(press(), up, front).do, 'hide');
  });

  test('dragged away, nothing is hidden', () => {
    for (const up of [
      press({ x: 700 + DOCK_CLICK_SLOP + 1 }),
      press({ y: 800 }),
      press({ x: Number.NaN }),
    ]) {
      assert.deepEqual(dockClickStep(press(), up, front), {
        do: 'nothing',
        why: 'moved',
      });
    }
  });

  test('held for the icon’s menu, nothing is hidden', () => {
    assert.equal(
      dockClickStep(press(), press({ at: 1000 + DOCK_CLICK_HOLD_MS }), front)
        .do,
      'hide',
    );
    assert.deepEqual(
      dockClickStep(
        press(),
        press({ at: 1000 + DOCK_CLICK_HOLD_MS + 1 }),
        front,
      ),
      { do: 'nothing', why: 'held' },
    );
  });

  test('only the front app: another in front now is never hidden', () => {
    const changed = { do: 'nothing', why: 'changed' };
    assert.deepEqual(
      dockClickStep(press(), press(), { pid: 7, bundleId: 'com.apple.mail' }),
      changed,
    );
    assert.deepEqual(
      dockClickStep(press(), press({ app: 'com.apple.mail' }), front),
      changed,
    );
    // An app in front without a bundle id can't be told apart.
    assert.deepEqual(
      dockClickStep(press({ app: '' }), press({ app: '' }), {
        pid: 9,
        bundleId: '',
      }),
      changed,
    );
  });

  test('with the app in front unknown, nothing is hidden', () => {
    for (const now of [
      null,
      { pid: 0, bundleId: SAFARI },
      { pid: -1, bundleId: SAFARI },
      { pid: 1.5, bundleId: SAFARI },
    ]) {
      assert.deepEqual(dockClickStep(press(), press(), now), {
        do: 'nothing',
        why: 'unknown',
      });
    }
  });
});

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess() {
    return true;
  }
  startInputTap(rules: string, report: (report: unknown) => void) {
    this.rules = JSON.parse(rules) as InputRules;
    this.report = report;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.rules) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
    this.report = null;
  }
  /** The kept press, as the tap says it going down or up. */
  click(
    kind: 'down' | 'up',
    more: { x?: number; at?: number; app?: string; id?: string } = {},
  ) {
    this.report?.({
      kind,
      id: `${DOCK_CLICK_OWNER}/${more.id ?? DOCK_ICON_RULE_ID}`,
      app: more.app ?? SAFARI,
      at: more.at ?? (kind === 'down' ? 1000 : 1080),
      x: more.x ?? 700,
      y: 880,
    });
  }
}

interface SetUpOptions {
  /** 'none': no native part; 'old': one from before hideApp. */
  native?: 'none' | 'old';
  front?: FrontApp | null | 'throws';
  hide?: boolean | 'throws';
}

function setUp(options: SetUpOptions = {}) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const hidden: number[] = [];
  const logged: string[] = [];
  const front =
    options.front === undefined
      ? { pid: 42, bundleId: SAFARI, name: 'Safari' }
      : options.front;
  const native: DockClickNative = {
    frontmostApp: () => {
      if (front === 'throws') throw new Error('/private/var/folders/x');
      return front;
    },
    hideApp: (pid) => {
      if (options.hide === 'throws') throw new Error('Gone');
      hidden.push(pid);
      return options.hide ?? true;
    },
  };
  const old: DockClickNative = { frontmostApp: native.frontmostApp };
  const tweak = dockClickTweak({
    native: () =>
      options.native === 'none'
        ? null
        : options.native === 'old'
          ? old
          : native,
    log: (message) => logged.push(message),
  });
  const failures: unknown[] = [];
  const ctx: TweakContext = {
    options: () => ({}),
    failed: (error) => failures.push(error),
    input,
  };
  return { tap, input, tweak, ctx, hidden, logged, failures };
}

describe('the tweak', () => {
  test('gives the tap its one rule, and takes it away as it stops', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    assert.deepEqual(t.tap.rules?.mouse.buttons, [
      {
        id: `${DOCK_CLICK_OWNER}/${DOCK_ICON_RULE_ID}`,
        button: 0,
        drop: true,
        target: 'front-app-dock-icon',
      },
    ]);
    t.tweak.stop();
    assert.equal(t.tap.rules, null);
  });

  test('a kept click hides the app in front, as it is let go of', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.click('down');
    assert.deepEqual(t.hidden, []);
    t.tap.click('up', { x: 702 });
    assert.deepEqual(t.hidden, [42]);
    assert.equal(t.tweak.last(), 'hide');
    t.tweak.stop();
  });

  test('a press dragged away or held hides nothing', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.click('down');
    t.tap.click('up', { x: 760 });
    t.tap.click('down');
    t.tap.click('up', { at: 3000 });
    assert.deepEqual(t.hidden, []);
    assert.equal(t.tweak.last(), 'nothing');
    t.tweak.stop();
  });

  test('another app in front by the release is never hidden', () => {
    const t = setUp({
      front: { pid: 7, bundleId: 'com.apple.mail', name: 'Mail' },
    });
    t.tweak.start(t.ctx);
    t.tap.click('down');
    t.tap.click('up');
    assert.deepEqual(t.hidden, []);
    t.tweak.stop();
  });

  test('a release without its press, or another rule’s, does nothing', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.click('up');
    t.tap.click('down', { id: 'other' });
    t.tap.click('up', { id: 'other' });
    assert.deepEqual(t.hidden, []);
    assert.equal(t.tweak.last(), null);
    t.tweak.stop();
  });

  test('a press under way when it stops hides nothing', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.click('down');
    const report = t.tap.report;
    t.tweak.stop();
    report?.({
      kind: 'up',
      id: `${DOCK_CLICK_OWNER}/${DOCK_ICON_RULE_ID}`,
      app: SAFARI,
      at: 1080,
      x: 700,
      y: 880,
    });
    assert.deepEqual(t.hidden, []);
  });

  test('an app macOS won’t hide is logged, and the tweak goes on', () => {
    for (const hide of [false, 'throws'] as const) {
      const t = setUp({ hide });
      t.tweak.start(t.ctx);
      t.tap.click('down');
      t.tap.click('up');
      assert.equal(t.tweak.last(), 'refused');
      assert.ok(t.logged.length >= 1);
      assert.deepEqual(t.failures, []);
      assert.ok(t.tap.rules);
      t.tweak.stop();
    }
  });

  test('the app in front unread is logged without a path, and nothing is hidden', () => {
    for (const front of [null, 'throws'] as const) {
      const t = setUp({ front });
      t.tweak.start(t.ctx);
      t.tap.click('down');
      t.tap.click('up');
      assert.deepEqual(t.hidden, []);
      assert.equal(t.tweak.last(), 'nothing');
      for (const line of t.logged) assert.doesNotMatch(line, /private/);
      t.tweak.stop();
    }
  });

  test('it won’t start without the input monitor or a way to hide apps', () => {
    const t = setUp();
    assert.throws(() => t.tweak.start({ ...t.ctx, input: null }), {
      message: 'This Mac can’t watch the mouse.',
    });
    for (const native of ['none', 'old'] as const) {
      const u = setUp({ native });
      assert.throws(() => u.tweak.start(u.ctx), {
        message: 'This Mac can’t hide apps.',
      });
      assert.equal(u.tap.rules, null);
    }
  });
});

describe('as a tweak', () => {
  test('is listed with what it needs', () => {
    assert.ok(TWEAK_SPECS.includes(DOCK_CLICK_HIDES));
    assert.equal(DOCK_CLICK_HIDES.id, 'dock-click-hides');
    assert.equal(DOCK_CLICK_HIDES.group, 'windows');
    assert.deepEqual(DOCK_CLICK_HIDES.needs, [
      'input-monitoring',
      'accessibility',
    ]);
    assert.deepEqual(optionsOf(DOCK_CLICK_HIDES, undefined), {});
  });

  function tweaksWith(needs: Record<string, NeedState>) {
    const t = setUp();
    const tweaks = new Tweaks({
      file: path.join(root, `${(files += 1)}.json`),
      need: (need: TweakNeed) => needs[need] ?? 'granted',
      macos: () => '15.1',
      input: t.input,
      log: () => {},
    });
    tweaks.add(t.tweak);
    return { ...t, tweaks };
  }

  for (const missing of ['input-monitoring', 'accessibility']) {
    test(`without ${missing} it doesn’t start, and says what is missing`, async () => {
      const t = tweaksWith({ [missing]: 'missing' });
      await t.tweaks.start();
      const row = await t.tweaks.set({ id: DOCK_CLICK_HIDES.id, on: true });
      assert.equal(row.on, true);
      assert.equal(row.running, false);
      assert.deepEqual(row.missing, [missing]);
      assert.equal(t.tap.rules, null);
      await t.tweaks.stop();
    });
  }

  test('turned on it keeps the click, and turned off it leaves nothing behind', async () => {
    const t = tweaksWith({});
    await t.tweaks.start();
    const row = await t.tweaks.set({ id: DOCK_CLICK_HIDES.id, on: true });
    assert.equal(row.running, true);
    assert.equal(t.tap.rules?.mouse.buttons.length, 1);
    await t.tweaks.set({ id: DOCK_CLICK_HIDES.id, on: false });
    assert.equal(t.tap.rules, null);
    await t.tweaks.stop();
  });
});
