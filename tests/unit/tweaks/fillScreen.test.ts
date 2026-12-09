// SPDX-License-Identifier: GPL-3.0-or-later
// Fill Screen on the Green Button: its rule, when a press and release make
// a click, where the window goes, Window Layouts filling the window under
// the button and putting it back, and the tweak as it runs with the one
// input monitor. The tap and the native part are fakes: no click is kept,
// no window is moved, and nothing is asked of the real Mac.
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
import {
  FILL_SCREEN_GREEN_BUTTON,
  TWEAK_SPECS,
} from '../../../shared/tweaks/catalog';
import { optionsOf } from '../../../shared/tweaks/decide';
import {
  carriedPoint,
  CLICK_SLOP,
  clickedThrough,
  GREEN_BUTTON_RULE_ID,
  greenButtonRule,
  greenButtonStep,
} from '../../../shared/tweaks/fillScreen';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import type { Display, Rect } from '../../../shared/windows/layout';
import { remember } from '../../../shared/windows/restore';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import {
  type GreenButtonDone,
  type WindowLayoutDeps,
  WindowLayouts,
} from '../../../src/launcher/features/windowLayouts';
import { type TweakContext, Tweaks } from '../../../src/tweaks';
import {
  FILL_SCREEN_OWNER,
  fillScreenTweak,
} from '../../../src/tweaks/fillScreen';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fill-screen-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

const MAIN: Display = {
  id: 1,
  frame: rect(0, 0, 1440, 900),
  visible: rect(0, 25, 1440, 805),
};
const OTHER: Display = {
  id: 2,
  frame: rect(1440, 0, 1920, 1080),
  visible: rect(1440, 25, 1920, 1055),
};

const window = (frame: Rect, more: { fullScreen?: boolean } = {}) => ({
  pid: 42,
  frame,
  resizable: true,
  fullScreen: more.fullScreen ?? false,
});

describe('the rule', () => {
  test('keeps only a plain left click on the green button', () => {
    const rule = greenButtonRule();
    assert.deepEqual(rule, {
      id: GREEN_BUTTON_RULE_ID,
      button: 0,
      drop: true,
      target: 'full-screen-button',
    });
    // No modifier is named: ⌥-click, and any other, goes through.
    assert.equal(rule.mods, undefined);
    const checked = checkInputRules({
      ...emptyInputRules(),
      mouse: { buttons: [rule], drags: [] },
    });
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
  });

  test('a target is needed to keep plain left clicks, and needs drop', () => {
    const rules = (button: unknown): unknown => ({
      ...emptyInputRules(),
      mouse: { buttons: [button], drags: [] },
    });
    for (const bad of [
      { id: 'l', button: 0, drop: true },
      { id: 'l', button: 0, target: 'full-screen-button' },
      { id: 'l', button: 0, drop: true, target: 'dock' },
      { id: 'l', button: 0, drop: true, target: 1 },
    ]) {
      assert.equal(checkInputRules(rules(bad)).ok, false, JSON.stringify(bad));
    }
    assert.equal(
      checkInputRules(
        rules({ id: 'r', button: 1, drop: true, target: 'full-screen-button' }),
      ).ok,
      true,
    );
  });

  test('another feature keeping the same press is refused; others are not', () => {
    const mine = { buttons: [greenButtonRule()] };
    const merged = (other: Parameters<typeof mergeRules>[0]) =>
      mergeRules(new Map([[FILL_SCREEN_OWNER, mine], ...other]));
    assert.equal(
      merged(new Map([['other', { buttons: [greenButtonRule()] }]])).ok,
      false,
    );
    // Every ⌘-click kept by another takes ⌘-clicks on the button too, but
    // this keeps only plain ones.
    assert.equal(
      merged(
        new Map([
          [
            'other',
            { buttons: [{ id: 'c', button: 0, mods: ['cmd'], drop: true }] },
          ],
        ]),
      ).ok,
      true,
    );
    // Watching the left button alongside is fine.
    assert.equal(
      merged(new Map([['other', { buttons: [{ id: 'w', button: 0 }] }]])).ok,
      true,
    );
  });
});

describe('a click', () => {
  test('is let go of where it was pressed, give or take a little', () => {
    const down = { x: 100, y: 50 };
    assert.equal(clickedThrough(down, down), true);
    assert.equal(clickedThrough(down, { x: 100 + CLICK_SLOP, y: 50 }), true);
    assert.equal(clickedThrough(down, { x: 104, y: 54 }), true);
    assert.equal(
      clickedThrough(down, { x: 100, y: 50 + CLICK_SLOP + 1 }),
      false,
    );
    assert.equal(clickedThrough(down, { x: 300, y: 50 }), false);
    assert.equal(clickedThrough(down, { x: Number.NaN, y: 50 }), false);
  });

  test('finds the button where it went with its window', () => {
    assert.deepEqual(
      carriedPoint({ x: 330, y: 210 }, rect(300, 200, 800, 500), MAIN.visible),
      { x: 30, y: 35 },
    );
  });
});

describe('where the window goes', () => {
  test('it fills the visible part of the display it is on', () => {
    assert.deepEqual(
      greenButtonStep(window(rect(300, 200, 800, 500)), [MAIN, OTHER], []),
      { do: 'fill', frame: MAIN.visible, display: MAIN },
    );
    assert.deepEqual(
      greenButtonStep(window(rect(1600, 100, 800, 500)), [MAIN, OTHER], []),
      { do: 'fill', frame: OTHER.visible, display: OTHER },
    );
  });

  test('the gaps chosen for Window Layouts are kept at the edges', () => {
    const step = greenButtonStep(window(rect(300, 200, 800, 500)), [MAIN], [], {
      between: 0,
      edge: 10,
    });
    assert.deepEqual(step, {
      do: 'fill',
      frame: rect(10, 35, 1420, 785),
      display: MAIN,
    });
  });

  test('filled already, it goes back to where it was before', () => {
    const was = rect(300, 200, 800, 500);
    const stack = remember([], 42, was, MAIN.visible);
    assert.deepEqual(greenButtonStep(window(MAIN.visible), [MAIN], stack), {
      do: 'restore',
      frame: was,
      display: MAIN,
    });
    // Another app's window at the same place isn't the one remembered.
    assert.deepEqual(
      greenButtonStep({ ...window(MAIN.visible), pid: 7 }, [MAIN], stack),
      { do: 'nothing' },
    );
  });

  test('filled already, with nowhere to go back to, it stays', () => {
    assert.deepEqual(greenButtonStep(window(MAIN.visible), [MAIN], []), {
      do: 'nothing',
    });
  });

  test('where it was is kept on the display, should that have changed', () => {
    const stack = remember([], 42, rect(1600, 100, 800, 500), MAIN.visible);
    const step = greenButtonStep(window(MAIN.visible), [MAIN], stack);
    assert.equal(step.do, 'restore');
    assert.ok(step.do === 'restore');
    assert.ok(step.frame.x + step.frame.width <= 1440);
  });

  test('a window in full screen, or with no display, gets the click', () => {
    assert.deepEqual(
      greenButtonStep(window(MAIN.frame, { fullScreen: true }), [MAIN], []),
      { do: 'press' },
    );
    assert.deepEqual(
      greenButtonStep(window(rect(300, 200, 800, 500)), [], []),
      { do: 'press' },
    );
  });
});

type Native = NonNullable<ReturnType<WindowLayoutDeps['native']>>;

/** Window Layouts over a pretend Mac with one window, its green button
 *  30 points in from its top left. */
function layoutsWith(
  given: {
    native?: Partial<Native> | null;
    obey?: (frame: Rect) => Rect | null;
    fullScreen?: boolean;
    /** The window is the one in front, for Restore. */
    focused?: boolean;
  } = {},
) {
  let frame = rect(300, 200, 800, 500);
  const done: string[] = [];
  const inside = (x: number, y: number) =>
    x >= frame.x &&
    y >= frame.y &&
    x < frame.x + frame.width &&
    y < frame.y + frame.height;
  const whole: Native = {
    focusedWindow: () =>
      given.focused
        ? { pid: 42, ...frame, resizable: true, fullScreen: false }
        : null,
    setWindowFrame: (pid, to) => {
      if (!given.focused || pid !== 42) return null;
      frame = to;
      return to;
    },
    screens: () => [MAIN, OTHER],
    windowAt: (x, y) =>
      inside(x, y)
        ? {
            pid: 42,
            ...frame,
            resizable: true,
            fullScreen: given.fullScreen ?? false,
          }
        : null,
    setWindowFrameAt: (x, y, pid, to) => {
      done.push(
        `move ${pid} at ${x},${y}: ${to.x},${to.y} ${to.width}×${to.height}`,
      );
      if (!inside(x, y) || pid !== 42) return null;
      const left = given.obey ? given.obey(to) : to;
      if (left) frame = left;
      return left;
    },
    pressFullScreenButtonAt: (x, y) => {
      done.push(`press at ${x},${y}`);
      return inside(x, y);
    },
  };
  const native = given.native === null ? null : { ...whole, ...given.native };
  const layouts = new WindowLayouts({
    native: () => native,
    trusted: () => true,
    hidePanel: async () => {},
  });
  return {
    layouts,
    done,
    frame: () => frame,
    button: () => ({ x: frame.x + 30, y: frame.y + 10 }),
  };
}

describe('Window Layouts and the green button', () => {
  test('a click fills the window under it, and a second puts it back', () => {
    const t = layoutsWith();
    assert.equal(t.layouts.canFillAt(), true);
    assert.equal(t.layouts.greenButton(t.button()), 'filled');
    assert.deepEqual(t.frame(), MAIN.visible);
    assert.equal(t.layouts.greenButton(t.button()), 'restored');
    assert.deepEqual(t.frame(), rect(300, 200, 800, 500));
    assert.equal(t.layouts.greenButton(t.button()), 'filled');
  });

  test('a window filled by the button is put back by Restore, too', async () => {
    const t = layoutsWith({ focused: true });
    assert.equal(t.layouts.greenButton(t.button()), 'filled');
    const result = await t.layouts.restore();
    assert.deepEqual(result, { kind: 'done', hide: true });
    assert.deepEqual(t.frame(), rect(300, 200, 800, 500));
  });

  test('a window the app left off the edge is put back inside, found by its button', () => {
    const t = layoutsWith({
      // The app keeps a height of 900, which goes past the visible part.
      obey: (to) => ({ ...to, height: Math.max(to.height, 900) }),
    });
    assert.equal(t.layouts.greenButton(t.button()), 'filled');
    assert.equal(t.done.length, 2);
    assert.match(t.done[1], /^move 42 at 30,35: /);
  });

  test('a window that can’t be filled gets the click, so it is never lost', () => {
    const t = layoutsWith({ obey: () => null });
    const at = t.button();
    assert.equal(t.layouts.greenButton(at), 'pressed');
    assert.deepEqual(t.done.at(-1), `press at ${at.x},${at.y}`);
  });

  test('a window in full screen gets the click, which takes it out', () => {
    const t = layoutsWith({ fullScreen: true });
    assert.equal(t.layouts.greenButton(t.button()), 'pressed');
    assert.deepEqual(t.frame(), rect(300, 200, 800, 500));
  });

  test('with no window there, the button is pressed if there is one', () => {
    const t = layoutsWith();
    assert.equal(t.layouts.greenButton({ x: 5, y: 5 }), 'nothing');
    assert.deepEqual(t.done, ['press at 5,5']);
  });

  test('a native part from before the green button does nothing', () => {
    const old = layoutsWith({
      native: {
        windowAt: undefined,
        setWindowFrameAt: undefined,
        pressFullScreenButtonAt: undefined,
      },
    });
    assert.equal(old.layouts.canFillAt(), false);
    assert.equal(old.layouts.greenButton(old.button()), 'nothing');
    const none = layoutsWith({ native: null });
    assert.equal(none.layouts.canFillAt(), false);
    assert.equal(none.layouts.greenButton(none.button()), 'nothing');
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
  click(kind: 'down' | 'up', x: number, y: number, id = GREEN_BUTTON_RULE_ID) {
    this.report?.({
      kind,
      id: `${FILL_SCREEN_OWNER}/${id}`,
      app: 'com.apple.Notes',
      at: 0,
      x,
      y,
    });
  }
}

function setUp(options: { windows?: 'none' | 'old'; throws?: boolean } = {}) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const asked: { x: number; y: number }[] = [];
  const logged: string[] = [];
  const windows = {
    canFillAt: () => options.windows !== 'old',
    greenButton: (at: { x: number; y: number }): GreenButtonDone => {
      asked.push(at);
      if (options.throws) throw new Error('No window');
      return 'filled';
    },
  };
  const tweak = fillScreenTweak({
    windows: () => (options.windows === 'none' ? null : windows),
    log: (message) => logged.push(message),
  });
  const failures: unknown[] = [];
  const ctx: TweakContext = {
    options: () => ({}),
    failed: (error) => failures.push(error),
    input,
  };
  return { tap, input, tweak, ctx, asked, logged, failures };
}

describe('the tweak', () => {
  test('gives the tap its one rule, and takes it away as it stops', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    assert.deepEqual(t.tap.rules?.mouse.buttons, [
      {
        id: `${FILL_SCREEN_OWNER}/${GREEN_BUTTON_RULE_ID}`,
        button: 0,
        drop: true,
        target: 'full-screen-button',
      },
    ]);
    t.tweak.stop();
    assert.equal(t.tap.rules, null);
  });

  test('a kept click fills the window where it was pressed', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.click('down', 330, 210);
    assert.deepEqual(t.asked, []);
    t.tap.click('up', 332, 211);
    assert.deepEqual(t.asked, [{ x: 330, y: 210 }]);
    assert.equal(t.tweak.last(), 'filled');
    t.tweak.stop();
  });

  test('a press dragged away from the button is taken back', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.click('down', 330, 210);
    t.tap.click('up', 400, 260);
    assert.deepEqual(t.asked, []);
    t.tweak.stop();
  });

  test('a release without its press, or another rule’s, does nothing', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.click('up', 330, 210);
    t.tap.click('down', 330, 210, 'other');
    t.tap.click('up', 330, 210, 'other');
    assert.deepEqual(t.asked, []);
    t.tweak.stop();
  });

  test('a press under way when it stops fills nothing', () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.click('down', 330, 210);
    const report = t.tap.report;
    t.tweak.stop();
    report?.({
      kind: 'up',
      id: `${FILL_SCREEN_OWNER}/${GREEN_BUTTON_RULE_ID}`,
      app: '',
      at: 0,
      x: 330,
      y: 210,
    });
    assert.deepEqual(t.asked, []);
  });

  test('a window that can’t be filled is logged, and the tweak goes on', () => {
    const t = setUp({ throws: true });
    t.tweak.start(t.ctx);
    t.tap.click('down', 330, 210);
    t.tap.click('up', 330, 210);
    assert.equal(t.logged.length, 1);
    assert.doesNotMatch(t.logged[0], /\//);
    assert.deepEqual(t.failures, []);
    assert.ok(t.tap.rules);
    t.tweak.stop();
  });

  test('it won’t start without the input monitor or a way to move windows', () => {
    const t = setUp();
    assert.throws(() => t.tweak.start({ ...t.ctx, input: null }), {
      message: 'This Mac can’t watch the mouse.',
    });
    for (const windows of ['none', 'old'] as const) {
      const u = setUp({ windows });
      assert.throws(() => u.tweak.start(u.ctx), {
        message: 'This Mac can’t move windows.',
      });
      assert.equal(u.tap.rules, null);
    }
  });
});

describe('as a tweak', () => {
  test('is listed with what it needs', () => {
    assert.ok(TWEAK_SPECS.includes(FILL_SCREEN_GREEN_BUTTON));
    assert.equal(FILL_SCREEN_GREEN_BUTTON.id, 'fill-screen-green-button');
    assert.equal(FILL_SCREEN_GREEN_BUTTON.group, 'windows');
    assert.deepEqual(FILL_SCREEN_GREEN_BUTTON.needs, [
      'input-monitoring',
      'accessibility',
    ]);
    assert.deepEqual(optionsOf(FILL_SCREEN_GREEN_BUTTON, undefined), {});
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
      const row = await t.tweaks.set({
        id: FILL_SCREEN_GREEN_BUTTON.id,
        on: true,
      });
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
    const row = await t.tweaks.set({
      id: FILL_SCREEN_GREEN_BUTTON.id,
      on: true,
    });
    assert.equal(row.running, true);
    assert.equal(t.tap.rules?.mouse.buttons.length, 1);
    await t.tweaks.set({ id: FILL_SCREEN_GREEN_BUTTON.id, on: false });
    assert.equal(t.tap.rules, null);
    await t.tweaks.stop();
  });
});
