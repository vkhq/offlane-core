// SPDX-License-Identifier: GPL-3.0-or-later
// A modifier tapped twice as an item's hotkey: how the recorder hears one,
// how one is written, shown and checked, and how the launcher holds one
// through the one input monitor rather than the screen. The tap is a fake,
// so no permission is asked of this machine.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { InputRules } from '../../shared/input/rules';
import { hotkeyProblem, readBindings } from '../../shared/launcher/bindings';
import {
  DOUBLE_TAP_MS,
  DOUBLE_TAP_REFUSED,
  DoubleTapRecorder,
  doubleTapOf,
  formatAccelerator,
  isValidAccelerator,
  isValidHotkey,
  type KeyStroke,
} from '../../shared/launcher/hotkey';
import { LAUNCHER_ROW_ID, withProblems } from '../../shared/launcher/keysPage';
import { type InputTap, InputMonitor } from '../../src/input/monitor';
import {
  ItemBindings,
  ItemHotkeys,
} from '../../src/launcher/features/bindings';
import {
  DOUBLE_TAP_OWNER,
  DoubleTapHotkeys,
} from '../../src/launcher/features/doubleTaps';
import { KeysAndNames } from '../../src/launcher/features/keys';
import { LauncherStore } from '../../src/launcher/store';
import { Views } from '../../src/launcher/views';

// ---- The recorder

const CODES = {
  Command: 'MetaLeft',
  Control: 'ControlLeft',
  Alt: 'AltLeft',
  Shift: 'ShiftLeft',
} as const;
type Mod = keyof typeof CODES;

/** A stroke as a page's keydown or keyup gives it: the modifier's own flag
 *  is set while it is down, as browsers do. */
function stroke(
  type: 'down' | 'up',
  code: string,
  at: number,
  held: Mod[] = [],
  repeat = false,
): KeyStroke {
  const own = Object.entries(CODES).find(([, one]) => one === code)?.[0];
  const down = new Set<string>(held);
  if (own && type === 'down') down.add(own);
  if (code === 'MetaRight' && type === 'down') down.add('Command');
  return {
    type,
    code,
    at,
    repeat,
    metaKey: down.has('Command'),
    ctrlKey: down.has('Control'),
    altKey: down.has('Alt'),
    shiftKey: down.has('Shift'),
  };
}

/** A modifier pressed at `down` and let go of at `up`. */
const tap = (mod: Mod, down: number, up: number): KeyStroke[] => [
  stroke('down', CODES[mod], down),
  stroke('up', CODES[mod], up),
];

/** What the recorder heard, playing these through a fresh one. */
function heard(strokes: KeyStroke[], ms?: number): string[] {
  const recorder = new DoubleTapRecorder(ms);
  return strokes.flatMap((one) => recorder.feed(one) ?? []);
}

describe('the recorder hears a double tap', () => {
  test('two quick taps of each modifier', () => {
    for (const mod of Object.keys(CODES) as Mod[]) {
      assert.deepEqual(heard([...tap(mod, 0, 80), ...tap(mod, 200, 260)]), [
        `${mod}+${mod}`,
      ]);
    }
  });

  test('the timing window: a gap or a hold up to it counts, longer doesn’t', () => {
    const ms = DOUBLE_TAP_MS;
    assert.deepEqual(heard([...tap('Alt', 0, ms), ...tap('Alt', 2 * ms, 0)]), [
      'Alt+Alt',
    ]);
    // The gap after the first tap is too long.
    assert.deepEqual(
      heard([...tap('Alt', 0, 50), ...tap('Alt', 50 + ms + 1, 500)]),
      [],
    );
    // The first tap is held too long: it is a modifier being held.
    assert.deepEqual(
      heard([...tap('Alt', 0, ms + 1), ...tap('Alt', ms + 50, ms + 90)]),
      [],
    );
    // A window of its own.
    assert.deepEqual(
      heard([...tap('Alt', 0, 50), ...tap('Alt', 200, 240)], 120),
      [],
    );
  });

  test('a modifier held with another key doesn’t count', () => {
    // ⌥A types "å": the ⌥ is held with a key, so it isn't a tap.
    const typed: KeyStroke[] = [
      stroke('down', 'AltLeft', 0),
      stroke('down', 'KeyA', 20, ['Alt']),
      stroke('up', 'KeyA', 40, ['Alt']),
      stroke('up', 'AltLeft', 60),
      ...tap('Alt', 120, 160),
    ];
    assert.deepEqual(heard(typed), []);
    // A key between two taps spoils it too.
    const between: KeyStroke[] = [
      ...tap('Alt', 0, 40),
      stroke('down', 'KeyA', 60),
      stroke('up', 'KeyA', 70),
      ...tap('Alt', 100, 140),
    ];
    assert.deepEqual(heard(between), []);
  });

  test('a modifier held with another modifier doesn’t count', () => {
    const withShift: KeyStroke[] = [
      stroke('down', 'ShiftLeft', 0),
      stroke('down', 'AltLeft', 10, ['Shift']),
      stroke('up', 'AltLeft', 50, ['Shift']),
      stroke('up', 'ShiftLeft', 60),
      ...tap('Alt', 120, 160),
    ];
    assert.deepEqual(heard(withShift), []);
    // Two different modifiers tapped one after the other aren't a pair.
    assert.deepEqual(
      heard([...tap('Alt', 0, 40), ...tap('Command', 80, 120)]),
      [],
    );
  });

  test('the right-hand key counts as the same modifier', () => {
    assert.deepEqual(
      heard([
        ...tap('Command', 0, 40),
        stroke('down', 'MetaRight', 100),
        stroke('up', 'MetaRight', 140),
      ]),
      ['Command+Command'],
    );
  });

  test('a third tap starts again, and a reset forgets the first', () => {
    assert.deepEqual(
      heard([
        ...tap('Alt', 0, 40),
        ...tap('Alt', 80, 120),
        ...tap('Alt', 160, 200),
      ]),
      ['Alt+Alt'],
    );
    const recorder = new DoubleTapRecorder();
    for (const one of tap('Alt', 0, 40)) recorder.feed(one);
    recorder.reset();
    assert.equal(recorder.feed(stroke('down', 'AltLeft', 80)), null);
  });

  test('a modifier repeating as it is held changes nothing', () => {
    assert.deepEqual(
      heard([
        stroke('down', 'AltLeft', 0),
        stroke('down', 'AltLeft', 30, [], true),
        stroke('up', 'AltLeft', 50),
        ...tap('Alt', 100, 140),
      ]),
      ['Alt+Alt'],
    );
  });
});

// ---- Writing, showing and checking one

describe('a double tap as a hotkey', () => {
  test('is the modifier written twice, and nothing else is', () => {
    assert.equal(doubleTapOf('Alt+Alt'), 'Alt');
    assert.equal(doubleTapOf('Shift+Shift'), 'Shift');
    for (const not of [
      'Alt',
      'Alt+Alt+Alt',
      'Alt+Command',
      'Fn+Fn',
      'A+A',
      'alt+alt',
      42,
      null,
    ]) {
      assert.equal(doubleTapOf(not), null, String(not));
    }
  });

  test('is an item’s hotkey, but never an accelerator for the screen', () => {
    assert.ok(isValidHotkey('Command+Command'));
    assert.ok(isValidHotkey('Control+Alt+K'));
    assert.ok(!isValidAccelerator('Command+Command'));
    assert.ok(!isValidHotkey('Alt+Command'));
    // ⇧ tapped twice types nothing, so unlike ⇧ with a key it may be one.
    assert.equal(hotkeyProblem('Shift+Shift'), null);
    assert.notEqual(hotkeyProblem('Shift+A'), null);
  });

  test('is shown as the symbol twice', () => {
    assert.equal(formatAccelerator('Alt+Alt'), '⌥ ⌥');
    assert.equal(formatAccelerator('Command+Command'), '⌘ ⌘');
    assert.equal(formatAccelerator('Control+Control', { shift: false }), '⌃ ⌃');
  });

  test('is kept from disk, once', () => {
    assert.deepEqual(
      readBindings(
        {
          'tool:a': { hotkey: 'Alt+Alt' },
          'tool:b': { hotkey: 'Alt+Alt' },
          'tool:c': { hotkey: 'Fn+Fn' },
        },
        [],
      ),
      { 'tool:a': { hotkey: 'Alt+Alt' } },
    );
  });

  test('one not heard says Input Monitoring is missing, not another app', () => {
    const [row] = withProblems(
      [
        {
          itemId: 'tool:a',
          kind: 'tool',
          title: 'A',
          hotkey: 'Alt+Alt',
          hotkeyOk: false,
          can: { alias: true, hotkey: true, remove: true },
        },
      ],
      [],
    );
    assert.deepEqual(row.problems, [
      { on: 'hotkey', why: 'refused', text: DOUBLE_TAP_REFUSED },
    ]);
  });
});

// ---- Held through the input monitor

class FakeTap implements InputTap {
  access = { listen: false, post: false };
  /** What asking gives. */
  grants = true;
  asked: string[] = [];
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;

  inputAccess() {
    return { ...this.access };
  }
  askInputAccess(what: 'listen' | 'post') {
    this.asked.push(what);
    if (this.grants) this.access[what] = true;
    return this.access[what];
  }
  startInputTap(rules: string, report: (report: unknown) => void) {
    this.rules = JSON.parse(rules) as InputRules;
    this.report = report;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.report) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
    this.report = null;
  }
}

const dir = mkdtempSync(path.join(tmpdir(), 'double-taps-'));
const stores: LauncherStore[] = [];
after(() => {
  for (const store of stores) store.flush();
  rmSync(dir, { recursive: true, force: true });
});

/** Items' bindings as the launcher makes them: accelerators go to a fake
 *  screen, double taps to the monitor. */
function setup({ tap = new FakeTap() as FakeTap | null } = {}) {
  const store = new LauncherStore(path.join(dir, `${stores.length}.json`));
  stores.push(store);
  const monitor = new InputMonitor({ tap: () => tap, log: () => {} });
  const doubleTaps = new DoubleTapHotkeys({ monitor, log: () => {} });
  const screen = new Map<string, () => void>();
  const pressed: string[] = [];
  const state = { on: true };
  const bindings = new ItemBindings({
    store,
    views: new Views(() => {}),
    hotkeys: new ItemHotkeys({
      register: (accelerator, onPress) => {
        if (doubleTapOf(accelerator)) {
          return doubleTaps.register(accelerator, onPress);
        }
        screen.set(accelerator, onPress);
        return { ok: true };
      },
      unregister: (accelerator) =>
        doubleTapOf(accelerator)
          ? doubleTaps.unregister(accelerator)
          : void screen.delete(accelerator),
      onPress: (itemId) => void pressed.push(itemId),
      prepare: (accelerator) =>
        !doubleTapOf(accelerator) || doubleTaps.ask() ? null : 'Not allowed',
    }),
    on: () => state.on,
    nameOf: (itemId) => itemId.replace(/^\w+:/, ''),
  });
  const keys = new KeysAndNames({
    store,
    bindings,
    snippets: { keywords: () => [], setKeyword: async () => null },
    system: { list: () => [], refresh: async () => {} },
    nameOf: (itemId) => itemId.replace(/^\w+:/, ''),
    off: () => false,
    launcherHotkeyOk: () => true,
    setLauncherHotkey: async (hotkey) => {
      store.setSettings({ hotkey });
      return true;
    },
  });
  /** The tap says a double tap was made. */
  const make = (mod: string) =>
    tap?.report?.({
      kind: 'double',
      id: `${DOUBLE_TAP_OWNER}/${mod}`,
      app: 'com.example.a',
      at: 1,
    });
  return {
    store,
    monitor,
    doubleTaps,
    bindings,
    keys,
    screen,
    pressed,
    state,
    make,
    tap,
  };
}

describe('the launcher holds a double tap', () => {
  test('through the monitor, as a rule that only listens', () => {
    const { bindings, tap, make, pressed, screen } = setup();
    assert.equal(bindings.setHotkey('tool:a', 'Alt+Alt'), null);
    assert.deepEqual(tap?.asked, ['listen']);
    assert.deepEqual(tap?.rules?.keys, [
      { id: `${DOUBLE_TAP_OWNER}/opt`, double: 'opt', ms: DOUBLE_TAP_MS },
    ]);
    assert.equal(screen.size, 0);
    make('opt');
    make('cmd');
    assert.deepEqual(pressed, ['tool:a']);
    assert.equal(bindings.rows()[0].hotkeyOk, true);
  });

  test('beside an accelerator, each where it belongs', () => {
    const { bindings, tap, make, pressed, screen } = setup();
    bindings.setHotkey('tool:a', 'Command+Command');
    bindings.setHotkey('tool:b', 'Control+Alt+B');
    bindings.setHotkey('tool:c', 'Shift+Shift');
    assert.deepEqual([...screen.keys()], ['Control+Alt+B']);
    assert.deepEqual(
      tap?.rules?.keys.map(({ id }) => id),
      [`${DOUBLE_TAP_OWNER}/cmd`, `${DOUBLE_TAP_OWNER}/shift`],
    );
    make('shift');
    make('cmd');
    assert.deepEqual(pressed, ['tool:c', 'tool:a']);
  });

  test('changed or removed, its rule goes with it, and the tap stops with the last', () => {
    const { bindings, tap } = setup();
    bindings.setHotkey('tool:a', 'Alt+Alt');
    bindings.setHotkey('tool:a', 'Control+Control');
    assert.deepEqual(
      tap?.rules?.keys.map(({ id }) => id),
      [`${DOUBLE_TAP_OWNER}/ctrl`],
    );
    bindings.setHotkey('tool:a', '');
    assert.equal(tap?.rules, null);
    assert.equal(tap?.report, null);
  });

  test('the launcher turned off leaves nothing listening', () => {
    const { bindings, tap, state, monitor } = setup();
    bindings.setHotkey('tool:a', 'Alt+Alt');
    state.on = false;
    bindings.sync();
    assert.equal(tap?.rules, null);
    assert.equal(monitor.status().running, false);
    // Kept, to be held again once it is back on.
    state.on = true;
    bindings.sync();
    const again = tap as FakeTap;
    assert.equal(again.rules?.keys.length, 1);
  });

  test('stopping lets go of every one', () => {
    const { bindings, doubleTaps, tap } = setup();
    bindings.setHotkey('tool:a', 'Alt+Alt');
    doubleTaps.stop();
    assert.equal(tap?.rules, null);
  });
});

describe('what it refuses', () => {
  test('Input Monitoring not given: refused, nothing kept, nothing listening', () => {
    const fake = new FakeTap();
    fake.grants = false;
    const { bindings, store } = setup({ tap: fake });
    assert.equal(bindings.setHotkey('tool:a', 'Alt+Alt'), 'Not allowed');
    assert.deepEqual(fake.asked, ['listen']);
    assert.equal(store.bindings()['tool:a'], undefined);
    assert.equal(fake.rules, null);
  });

  test('macOS is never asked at start, only as the person sets one', () => {
    const fake = new FakeTap();
    const { bindings, store } = setup({ tap: fake });
    store.saveBinding('tool:a', { hotkey: 'Alt+Alt' });
    bindings.sync();
    assert.deepEqual(fake.asked, []);
    assert.equal(fake.rules, null);
    // Shown as not heard, which the keys page says why.
    assert.equal(bindings.rows()[0].hotkeyOk, false);
  });

  test('allowed later in System Settings, it is heard from when it is next looked at', () => {
    const fake = new FakeTap();
    const { bindings, store, monitor, make, pressed } = setup({ tap: fake });
    store.saveBinding('tool:a', { hotkey: 'Alt+Alt' });
    bindings.sync();
    assert.equal(bindings.rows()[0].hotkeyOk, false);
    fake.access.listen = true;
    // Looking at it starts the monitor, with nothing asked of macOS.
    assert.equal(bindings.rows()[0].hotkeyOk, true);
    assert.equal(monitor.status().running, true);
    assert.deepEqual(fake.asked, []);
    make('opt');
    assert.deepEqual(pressed, ['tool:a']);
  });

  test('a Mac with no tap: refused as not heard', () => {
    const { bindings } = setup({ tap: null });
    assert.equal(bindings.setHotkey('tool:a', 'Alt+Alt'), 'Not allowed');
  });

  test('another item, or the launcher, with the same', () => {
    const { bindings, store } = setup();
    bindings.setHotkey('tool:a', 'Alt+Alt');
    assert.equal(
      bindings.setHotkey('tool:b', 'Alt+Alt'),
      'Another item has that one',
    );
    store.setSettings({ hotkey: 'Control+Alt+Space' });
    assert.notEqual(bindings.setHotkey('tool:b', 'Fn+Fn'), null);
  });
});

describe('on the keys page', () => {
  test('an item may have one', async () => {
    const { keys, store } = setup();
    const changed = await keys.set({ itemId: 'tool:a', hotkey: 'Alt+Alt' });
    assert.equal(changed.errors, undefined);
    assert.equal(store.bindings()['tool:a']?.hotkey, 'Alt+Alt');
    const row = changed.page.rows.find(({ itemId }) => itemId === 'tool:a');
    assert.deepEqual(row?.problems, []);
  });

  test('the launcher’s own can’t be one: the screen holds it, and only keys', async () => {
    const { keys, store } = setup();
    const before = store.getSettings().hotkey;
    const changed = await keys.set({
      itemId: LAUNCHER_ROW_ID,
      hotkey: 'Alt+Alt',
    });
    assert.equal(changed.errors?.hotkey, 'Use ⌘, ⌃ or ⌥ with another key');
    assert.equal(store.getSettings().hotkey, before);
  });
});
