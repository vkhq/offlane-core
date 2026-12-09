// SPDX-License-Identifier: GPL-3.0-or-later
// Window Cycler: its rules, the hold of ⌥ from the first Tab to its
// release, the windows it cycles through and the tweak as it runs with the
// one input monitor. The tap, the native part, Window List's windows, the
// screen and the timers are fakes: no key is watched, no window is raised
// and nothing is asked of the real Mac.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkInputRules,
  emptyInputRules,
  type InputRules,
} from '../../../shared/input/rules';
import { overlayOf, type OverlayView } from '../../../shared/launcher/overlay';
import { TWEAK_SPECS, WINDOW_CYCLER } from '../../../shared/tweaks/catalog';
import { optionsOf } from '../../../shared/tweaks/decide';
import {
  CYCLE_IDLE,
  type CycleEvent,
  type CycleState,
  cycleStep,
  CYCLER_OVERLAY_ID,
  CYCLER_RULES,
  type CyclerItem,
  cyclerItemId,
  cyclerItemOf,
  cyclerKeyOf,
  cyclerRules,
  cyclerView,
  cyclerWindows,
  ESCAPE_KEY,
  GRAVE_KEY,
  MAX_CYCLER_WINDOWS,
  readCyclerOptions,
  RELEASE_POLL_MS,
  SHOW_AFTER_MS,
  stepTo,
  TAB_KEY,
} from '../../../shared/tweaks/windowCycler';
import type { ListedWindow } from '../../../shared/windows/windowList';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import type { TweakContext } from '../../../src/tweaks';
import {
  WINDOW_CYCLER_OWNER,
  windowCyclerTweak,
  type WindowCyclerDeps,
  type WindowCyclerNative,
} from '../../../src/tweaks/windowCycler';

const item = (id: number, pid = 500): CyclerItem => ({
  id,
  pid,
  title: `Window ${id}`,
  detail: 'Safari',
});

const A = item(1);
const B = item(2);
const C = item(3, 600);

describe('the keys', () => {
  test('are ⌥Tab and ⌥⇧Tab, ⌥` and ⌥⇧` if on, and ⌥Esc only while open', () => {
    const on = { appKey: true };
    assert.deepEqual(cyclerRules(on, false), [
      { id: 'next', key: TAB_KEY, mods: ['opt'] },
      { id: 'back', key: TAB_KEY, mods: ['opt', 'shift'] },
      { id: 'app-next', key: GRAVE_KEY, mods: ['opt'] },
      { id: 'app-back', key: GRAVE_KEY, mods: ['opt', 'shift'] },
    ]);
    assert.deepEqual(cyclerRules(on, true).at(-1), {
      id: 'cancel',
      key: ESCAPE_KEY,
      mods: ['opt'],
    });
    // Off, ⌥` types as it always has.
    assert.deepEqual(
      cyclerRules({ appKey: false }, false).map(({ id }) => id),
      ['next', 'back'],
    );
  });

  test('are rules the monitor takes', () => {
    const rules = cyclerRules({ appKey: true }, true);
    const checked = checkInputRules({
      ...emptyInputRules(),
      swallow: rules.map((rule) => ({
        ...rule,
        id: `${WINDOW_CYCLER_OWNER}/${rule.id}`,
      })),
    });
    assert.ok(checked.ok, checked.ok ? '' : checked.error);
  });

  test('each rule means one thing', () => {
    assert.deepEqual(cyclerKeyOf(CYCLER_RULES.next), {
      type: 'press',
      scope: 'all',
      back: false,
    });
    assert.deepEqual(cyclerKeyOf(CYCLER_RULES.back), {
      type: 'press',
      scope: 'all',
      back: true,
    });
    assert.deepEqual(cyclerKeyOf(CYCLER_RULES.appNext), {
      type: 'press',
      scope: 'app',
      back: false,
    });
    assert.deepEqual(cyclerKeyOf(CYCLER_RULES.appBack), {
      type: 'press',
      scope: 'app',
      back: true,
    });
    assert.deepEqual(cyclerKeyOf(CYCLER_RULES.cancel), { type: 'cancel' });
    assert.equal(cyclerKeyOf('quit'), null);
  });

  test('⌥` is on unless turned off', () => {
    assert.deepEqual(readCyclerOptions({}), { appKey: true });
    assert.deepEqual(readCyclerOptions({ appKey: false }), { appKey: false });
    assert.deepEqual(readCyclerOptions({ appKey: 'no' }), { appKey: true });
    assert.deepEqual(readCyclerOptions(null), { appKey: true });
    assert.deepEqual(optionsOf(WINDOW_CYCLER, undefined), { appKey: true });
  });

  test('it is listed with the other tweaks, needing what keeps a key and raises a window', () => {
    assert.ok(TWEAK_SPECS.includes(WINDOW_CYCLER));
    assert.equal(WINDOW_CYCLER.group, 'windows');
    assert.deepEqual(WINDOW_CYCLER.needs, [
      'input-monitoring',
      'accessibility',
    ]);
  });
});

describe('the windows cycled through', () => {
  const byUse = [A, B, C, item(4, 600)];

  test('are every window by last use, or the front app’s', () => {
    assert.deepEqual(cyclerWindows(byUse, 'all', 600), byUse);
    assert.deepEqual(ids(cyclerWindows(byUse, 'app', 600)), [3, 4]);
    // Where macOS doesn't say which app is in front, the front window's.
    assert.deepEqual(ids(cyclerWindows(byUse, 'app', null)), [1, 2]);
    assert.deepEqual(cyclerWindows([], 'app', null), []);
    assert.deepEqual(cyclerWindows(byUse, 'app', 999), []);
  });

  test('are no more than the overlay shows', () => {
    const many = Array.from({ length: 80 }, (_, i) => item(i + 1));
    assert.equal(cyclerWindows(many, 'all', null).length, MAX_CYCLER_WINDOWS);
    assert.deepEqual(cyclerWindows(many, 'all', null)[0], many[0]);
  });

  test('a step on from the window in front is the one used before; back, the one used least lately', () => {
    assert.equal(stepTo(1, 4), 1);
    assert.equal(stepTo(-1, 4), 3);
    assert.equal(stepTo(5, 4), 1);
    assert.equal(stepTo(-6, 4), 2);
    assert.equal(stepTo(1, 1), 0);
    assert.equal(stepTo(3, 0), 0);
  });
});

describe('the overlay', () => {
  test('is one a screen shows, with the window selected, taking clicks but not keys', () => {
    const view = cyclerView([A, { ...B, image: 'window-cycler:2' }], 1, true);
    assert.deepEqual(overlayOf(view), view);
    assert.equal(view.id, CYCLER_OVERLAY_ID);
    assert.equal(view.clickThrough, false);
    assert.ok(view.content.kind === 'windows');
    assert.equal(view.content.selectedId, cyclerItemId(2));
    assert.equal(view.content.pictures, true);
    assert.deepEqual(view.content.items[1], {
      id: 'window-2',
      title: 'Window 2',
      detail: 'Safari',
      image: 'window-cycler:2',
    });
  });

  test('a row’s id names its window, and nothing else does', () => {
    assert.equal(cyclerItemOf(cyclerItemId(42)), 42);
    assert.equal(cyclerItemOf('window-x'), null);
    assert.equal(cyclerItemOf(null), null);
    assert.equal(cyclerItemOf('window-1234567890'), null);
  });
});

/** Runs events through the cycler from idle, giving each step's actions. */
function run(events: CycleEvent[]): {
  state: CycleState;
  actions: string[][];
  focused: number[];
} {
  let state: CycleState = CYCLE_IDLE;
  const actions: string[][] = [];
  const focused: number[] = [];
  for (const event of events) {
    const step = cycleStep(state, event);
    state = step.state;
    actions.push(step.actions.map((one) => one.type));
    for (const action of step.actions) {
      if (action.type === 'focus') focused.push(action.window.id);
    }
  }
  return { state, actions, focused };
}

const press = (
  ask: number,
  back = false,
  scope: 'all' | 'app' = 'all',
): CycleEvent => ({
  type: 'press',
  scope,
  back,
  ask,
});
const listed = (ask: number, windows = [A, B, C]): CycleEvent => ({
  type: 'listed',
  ask,
  windows,
  pictures: false,
});

describe('the hold and release', () => {
  test('a quick ⌥Tab goes back to the window used before, never showing', () => {
    const { state, actions, focused } = run([
      press(1),
      { type: 'released' },
      listed(1),
    ]);
    assert.deepEqual(actions, [['watch', 'list'], [], ['focus', 'end']]);
    assert.deepEqual(focused, [B.id]);
    assert.deepEqual(state, CYCLE_IDLE);
  });

  test('held, it shows after a moment; each Tab moves on; letting go focuses', () => {
    const { state, actions, focused } = run([
      press(1),
      listed(1),
      { type: 'show' },
      press(2),
      { type: 'released' },
    ]);
    assert.deepEqual(actions, [
      ['watch', 'list'],
      ['wait'],
      ['show'],
      ['show'],
      ['hide', 'focus', 'end'],
    ]);
    assert.deepEqual(focused, [C.id]);
    assert.deepEqual(state, CYCLE_IDLE);
    const waited = cycleStep(
      { phase: 'listing', scope: 'all', steps: 1, released: false, ask: 1 },
      listed(1),
    ).actions[0];
    assert.deepEqual(waited, { type: 'wait', ms: SHOW_AFTER_MS });
  });

  test('Tabs pressed before the windows come are counted', () => {
    const { focused } = run([
      press(1),
      press(2),
      press(3),
      { type: 'released' },
      listed(1),
    ]);
    // Three on from the front among three windows is the front again.
    assert.deepEqual(focused, [A.id]);
    const back = run([
      press(1),
      press(2, true),
      press(3, true),
      listed(1),
      { type: 'released' },
    ]);
    assert.deepEqual(back.focused, [C.id]);
  });

  test('⇧ goes back, and the selection goes round', () => {
    const { focused, state } = run([
      press(1, true),
      listed(1),
      press(2, true),
      press(3, true),
      press(4, true),
      { type: 'released' },
    ]);
    // Back from the front: C, then B, A, and round to C.
    assert.deepEqual(focused, [C.id]);
    assert.deepEqual(state, CYCLE_IDLE);
  });

  test('the selection moves without showing until the moment has passed', () => {
    let state: CycleState = CYCLE_IDLE;
    for (const event of [press(1), listed(1)])
      state = cycleStep(state, event).state;
    const moved = cycleStep(state, press(2));
    assert.deepEqual(moved.actions, []);
    assert.equal(moved.state.phase === 'open' && moved.state.selected, 2);
    const shown = cycleStep(moved.state, { type: 'show' });
    const view = shown.actions[0];
    assert.ok(view.type === 'show' && view.view.content.kind === 'windows');
    assert.equal(view.view.content.selectedId, cyclerItemId(C.id));
    // Shown once only.
    assert.deepEqual(cycleStep(shown.state, { type: 'show' }).actions, []);
  });

  test('⌥Esc, or Secure Input, closes it and switches to nothing', () => {
    const shown = run([
      press(1),
      listed(1),
      { type: 'show' },
      { type: 'cancel' },
    ]);
    assert.deepEqual(shown.actions.at(-1), ['hide', 'end']);
    assert.deepEqual(shown.focused, []);
    const early = run([
      press(1),
      { type: 'cancel' },
      listed(1),
      { type: 'released' },
    ]);
    assert.deepEqual(early.actions, [['watch', 'list'], ['end'], [], []]);
    assert.deepEqual(early.focused, []);
    // Before the overlay showed there is nothing to hide.
    const unshown = run([press(1), listed(1), { type: 'cancel' }]);
    assert.deepEqual(unshown.actions.at(-1), ['end']);
  });

  test('with no window to switch to, it closes having shown nothing', () => {
    const { state, actions } = run([press(1), listed(1, [])]);
    assert.deepEqual(actions, [['watch', 'list'], ['end']]);
    assert.deepEqual(state, CYCLE_IDLE);
  });

  test('an older read’s answer is late, and left', () => {
    const { state, actions } = run([
      press(1),
      press(2, false, 'app'),
      listed(1),
    ]);
    assert.deepEqual(actions, [['watch', 'list'], ['list'], []]);
    assert.equal(state.phase, 'listing');
  });

  test('switching to the front app’s windows reads them again from the front', () => {
    const { focused, actions } = run([
      press(1),
      listed(1),
      { type: 'show' },
      press(2, false, 'app'),
      listed(2, [C, item(4, 600)]),
      { type: 'released' },
    ]);
    assert.deepEqual(actions[3], ['hide', 'list']);
    assert.deepEqual(focused, [4]);
  });

  test('a window clicked is switched to', () => {
    const { focused, actions } = run([
      press(1),
      listed(1),
      { type: 'show' },
      { type: 'pick', id: C.id },
    ]);
    assert.deepEqual(actions.at(-1), ['hide', 'focus', 'end']);
    assert.deepEqual(focused, [C.id]);
    // One it doesn't show is no window to switch to.
    const unknown = run([press(1), listed(1), { type: 'pick', id: 99 }]);
    assert.deepEqual(unknown.actions.at(-1), []);
    assert.equal(unknown.state.phase, 'open');
  });

  test('idle, nothing but a key does anything', () => {
    for (const event of [
      { type: 'released' },
      { type: 'show' },
      { type: 'cancel' },
      { type: 'pick', id: 1 },
      listed(1),
    ] as CycleEvent[]) {
      assert.deepEqual(cycleStep(CYCLE_IDLE, event), {
        state: CYCLE_IDLE,
        actions: [],
      });
    }
  });
});

// ---- The tweak

const ids = (windows: readonly { id: number }[]) => windows.map(({ id }) => id);

const listedWindow = (id: number, pid: number, app: string): ListedWindow => ({
  id,
  pid,
  app,
  bundleId: `org.example.${app.toLowerCase()}`,
  title: `${app} ${id}`,
  frame: { x: 0, y: 0, width: 800, height: 600 },
  onScreen: true,
  minimised: false,
  hidden: false,
  resizable: true,
  fullScreen: false,
});

const DESK = [
  listedWindow(11, 500, 'Safari'),
  listedWindow(12, 600, 'Notes'),
  listedWindow(13, 500, 'Safari'),
];

class FakeTap implements InputTap {
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;
  inputAccess() {
    return { listen: true, post: true };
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
  /** One of its keys pressed, as the tap says it. */
  key(rule: string, kind: 'down' | 'up' = 'down') {
    this.report?.({
      kind,
      id: `${WINDOW_CYCLER_OWNER}/${rule}`,
      app: 'org.example.safari',
      at: 0,
    });
  }
  secure(on: boolean) {
    this.report?.({ kind: 'secure', on });
  }
  ids(): string[] {
    return (this.rules?.swallow ?? []).map(({ id }) => id);
  }
}

function setUp(
  options: {
    appKey?: boolean;
    native?: Partial<WindowCyclerNative> | null;
  } = {},
) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  let clock = 0;
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  const state = {
    held: ['opt'] as string[],
    front: 500 as number | null,
    windows: DESK as ListedWindow[] | null | Error,
    pictures: false,
    raised: [] as number[],
    raises: true,
    reads: 0,
    shown: [] as OverlayView[],
    hidden: [] as string[],
    pressed: null as ((itemId: string | null) => void) | null,
    closed: 0,
    logs: [] as string[],
  };
  const native: WindowCyclerNative = {
    heldModifiers: () => [...state.held],
    frontmostApp: () =>
      state.front === null
        ? null
        : { pid: state.front, bundleId: 'org.example.safari', name: 'Safari' },
  };
  const windows: WindowCyclerDeps['windows'] = {
    byUse: async () => {
      state.reads += 1;
      if (state.windows instanceof Error) throw state.windows;
      return state.windows;
    },
    bringForward: async (window) => {
      state.raised.push(window.id);
      return state.raises;
    },
    cyclerImage: (window) =>
      state.pictures
        ? { key: `window-cycler:${window.id}`, picture: true }
        : { key: `icon:${window.bundleId}`, picture: false },
    cyclerClosed: () => {
      state.closed += 1;
    },
  };
  const tweak = windowCyclerTweak({
    native: () =>
      options.native === undefined
        ? native
        : (options.native as WindowCyclerNative | null),
    windows,
    overlay: (view, pressed) => {
      state.shown.push(view);
      state.pressed = pressed;
      return true;
    },
    hideOverlay: (id) => state.hidden.push(id),
    later: (fn, ms) => {
      const timer = { at: clock + ms, run: fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    log: (message) => state.logs.push(message),
  });
  const failures: unknown[] = [];
  const ctx: TweakContext = {
    options: () => ({ appKey: options.appKey ?? true }),
    failed: (error) => failures.push(error),
    input,
  };
  /** Moves the clock on, running each timer that comes due. */
  const wait = (ms: number) => {
    const until = clock + ms;
    for (;;) {
      const due = timers
        .filter((one) => !one.cancelled && one.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.cancelled = true;
      clock = due.at;
      due.run();
    }
    clock = until;
  };
  const pending = () => timers.filter((one) => !one.cancelled).length;
  return { tap, input, state, tweak, ctx, failures, wait, pending };
}

/** Lets the read of the windows answer. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const selectedOf = (view: OverlayView | undefined) =>
  view?.content.kind === 'windows' ? view.content.selectedId : null;

describe('the tweak', () => {
  test('gives the tap its keys, and ⌥Esc only while open', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    const own = (id: string) => `${WINDOW_CYCLER_OWNER}/${id}`;
    assert.deepEqual(
      t.tap.ids(),
      ['next', 'back', 'app-next', 'app-back'].map(own),
    );
    t.tap.key('next');
    assert.ok(t.tap.ids().includes(own('cancel')));
    await settle();
    t.state.held = [];
    t.wait(RELEASE_POLL_MS);
    assert.ok(!t.tap.ids().includes(own('cancel')));
    t.tweak.stop();
    assert.equal(t.tap.rules, null);
  });

  test('with ⌥` turned off, only ⌥Tab is kept', () => {
    const t = setUp({ appKey: false });
    t.tweak.start(t.ctx);
    assert.equal(t.tap.ids().length, 2);
    t.tweak.stop();
  });

  test('held, the overlay shows the windows by last use; letting go of ⌥ switches to the one selected', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('next');
    // Its release is the tap's to keep, and means nothing here.
    t.tap.key('next', 'up');
    await settle();
    assert.equal(t.tweak.state().phase, 'open');
    assert.equal(t.state.shown.length, 0);
    t.wait(SHOW_AFTER_MS);
    const first = t.state.shown.at(-1);
    assert.ok(first?.content.kind === 'windows');
    assert.deepEqual(
      first.content.items.map(({ id }) => id),
      ['window-11', 'window-12', 'window-13'],
    );
    assert.equal(first.content.items[0].image, 'icon:org.example.safari');
    assert.equal(first.content.pictures, false);
    assert.equal(selectedOf(first), 'window-12');
    t.tap.key('next');
    assert.equal(selectedOf(t.state.shown.at(-1)), 'window-13');
    t.state.held = [];
    t.wait(RELEASE_POLL_MS);
    await settle();
    assert.deepEqual(t.state.raised, [13]);
    assert.deepEqual(t.state.hidden, [CYCLER_OVERLAY_ID]);
    assert.deepEqual(t.tweak.state(), CYCLE_IDLE);
    assert.equal(t.state.closed, 1);
    assert.equal(t.pending(), 0);
    t.tweak.stop();
  });

  test('a quick ⌥Tab switches back without the overlay showing', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.state.held = [];
    t.tap.key('next');
    t.wait(RELEASE_POLL_MS);
    await settle();
    assert.deepEqual(t.state.raised, [12]);
    assert.deepEqual(t.state.shown, []);
    assert.equal(t.pending(), 0);
    t.tweak.stop();
  });

  test('⌥` cycles the front app’s own windows', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('app-next');
    await settle();
    t.wait(SHOW_AFTER_MS);
    const view = t.state.shown.at(-1);
    assert.ok(view?.content.kind === 'windows');
    assert.deepEqual(
      view.content.items.map(({ id }) => id),
      ['window-11', 'window-13'],
    );
    t.state.held = [];
    t.wait(RELEASE_POLL_MS);
    await settle();
    assert.deepEqual(t.state.raised, [13]);
    t.tweak.stop();
  });

  test('pictures of the windows where Screen Recording gives them', async () => {
    const t = setUp();
    t.state.pictures = true;
    t.tweak.start(t.ctx);
    t.tap.key('next');
    await settle();
    t.wait(SHOW_AFTER_MS);
    const view = t.state.shown.at(-1);
    assert.ok(view?.content.kind === 'windows');
    assert.equal(view.content.pictures, true);
    assert.equal(view.content.items[1].image, 'window-cycler:12');
    t.tweak.stop();
    // Stopping forgets the pictures handed out.
    assert.equal(t.state.closed, 1);
  });

  test('a window clicked in the overlay is switched to', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('next');
    await settle();
    t.wait(SHOW_AFTER_MS);
    t.state.pressed?.('window-13');
    await settle();
    assert.deepEqual(t.state.raised, [13]);
    assert.equal(t.pending(), 0);
    t.tweak.stop();
  });

  test('⌥Esc closes it, and nothing is switched to', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('next');
    await settle();
    t.wait(SHOW_AFTER_MS);
    t.tap.key('cancel');
    t.state.held = [];
    t.wait(RELEASE_POLL_MS * 4);
    await settle();
    assert.deepEqual(t.state.raised, []);
    assert.deepEqual(t.state.hidden, [CYCLER_OVERLAY_ID]);
    assert.equal(t.pending(), 0);
    t.tweak.stop();
  });

  test('Secure Input closes it, and nothing is switched to', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('next');
    await settle();
    t.wait(SHOW_AFTER_MS);
    t.tap.secure(true);
    t.state.held = [];
    t.wait(RELEASE_POLL_MS * 4);
    await settle();
    assert.deepEqual(t.state.raised, []);
    assert.deepEqual(t.tweak.state(), CYCLE_IDLE);
    t.tweak.stop();
  });

  test('where the keys held can’t be read, it closes rather than staying open', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.state.held = ['opt'];
    t.tap.key('next');
    await settle();
    // The native part now throws.
    t.state.held = null as unknown as string[];
    t.wait(RELEASE_POLL_MS);
    await settle();
    assert.deepEqual(t.tweak.state(), CYCLE_IDLE);
    assert.equal(t.pending(), 0);
    t.tweak.stop();
  });

  test('windows that can’t be read close it, having shown nothing', async () => {
    for (const windows of [null, new Error('no'), []]) {
      const t = setUp();
      t.state.windows = windows;
      t.tweak.start(t.ctx);
      t.tap.key('next');
      await settle();
      assert.deepEqual(t.tweak.state(), CYCLE_IDLE);
      assert.deepEqual(t.state.shown, []);
      assert.equal(t.pending(), 0);
      t.tweak.stop();
    }
  });

  test('a window that won’t come forward is logged, and nothing else breaks', async () => {
    const t = setUp();
    t.state.raises = false;
    t.tweak.start(t.ctx);
    t.state.held = [];
    t.tap.key('next');
    t.wait(RELEASE_POLL_MS);
    await settle();
    await settle();
    assert.deepEqual(t.state.raised, [12]);
    assert.ok(t.state.logs.some((line) => /brought forward/.test(line)));
    assert.deepEqual(t.failures, []);
    t.tweak.stop();
  });

  test('stopped while open, the overlay goes, nothing is switched to and its keys are let go', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('next');
    await settle();
    t.wait(SHOW_AFTER_MS);
    t.tweak.stop();
    assert.deepEqual(t.state.hidden, [CYCLER_OVERLAY_ID]);
    assert.equal(t.tap.rules, null);
    assert.equal(t.pending(), 0);
    t.state.held = [];
    t.wait(RELEASE_POLL_MS * 4);
    await settle();
    assert.deepEqual(t.state.raised, []);
    assert.deepEqual(t.tweak.state(), CYCLE_IDLE);
  });

  test('stopped while the windows are read, their answer is left', async () => {
    const t = setUp();
    t.tweak.start(t.ctx);
    t.tap.key('next');
    t.tweak.stop();
    await settle();
    assert.deepEqual(t.state.shown, []);
    assert.deepEqual(t.state.raised, []);
  });

  test('refuses to start without the input monitor or the native part', () => {
    const t = setUp({ native: null });
    assert.throws(() => t.tweak.start(t.ctx), /isn’t available/);
    const older = setUp({ native: { frontmostApp: () => null } });
    assert.throws(() => older.tweak.start(older.ctx), /isn’t available/);
    const none = setUp();
    assert.throws(
      () => none.tweak.start({ ...none.ctx, input: null }),
      /can’t watch keys/,
    );
    assert.equal(none.tap.rules, null);
  });
});
