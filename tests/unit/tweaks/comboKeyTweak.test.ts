// SPDX-License-Identifier: GPL-3.0-or-later
// Combo Key as it runs: the rule it gives the one input monitor, the key
// mapping it gives macOS through hidutil, and that turning it off puts both
// back as they were. The tap, hidutil and the native part are fakes: no key
// is held and macOS's mappings are never touched.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { InputRules } from '../../../shared/input/rules';
import {
  type KeyMapping,
  keyMappingJson,
  SPARE_KEY,
} from '../../../shared/tweaks/comboKey';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import { STOPPED_WORKING, Tweaks } from '../../../src/tweaks';
import { COMBO_OWNER, comboKeyTweak } from '../../../src/tweaks/comboKey';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'combo-key-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

const CAPS_LOCK = 0x7_0000_0039;
const RIGHT_OPT = 0x7_0000_00e6;
const F18 = 0x7_0000_006d;
const THEIRS = { src: CAPS_LOCK, dst: 0x7_0000_0029 };
const OTHER = { src: 0x7_0000_0064, dst: 0x7_0000_0035 };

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
  remaps(): unknown[] {
    return this.rules?.remaps ?? [];
  }
}

/** hidutil's user key mapping, as macOS would keep it. */
class FakeHidutil {
  mappings: KeyMapping[] = [];
  /** What `--get` prints in place of the mappings, if set. */
  printed: string | null = null;
  failSet = false;
  calls: string[][] = [];

  run = (args: string[]): Promise<string> => {
    this.calls.push(args);
    if (args.join(' ') === 'property --get UserKeyMapping') {
      return Promise.resolve(this.printed ?? this.print());
    }
    if (args[0] === 'property' && args[1] === '--set' && args[2]) {
      if (this.failSet) return Promise.reject(new Error('hidutil failed'));
      const set = JSON.parse(args[2]) as {
        UserKeyMapping: {
          HIDKeyboardModifierMappingSrc: number;
          HIDKeyboardModifierMappingDst: number;
        }[];
      };
      this.mappings = set.UserKeyMapping.map((one) => ({
        src: one.HIDKeyboardModifierMappingSrc,
        dst: one.HIDKeyboardModifierMappingDst,
      }));
      return Promise.resolve('');
    }
    return Promise.reject(new Error('unknown arguments'));
  };

  print(): string {
    if (this.mappings.length === 0) return '(null)\n';
    const blocks = this.mappings.map(
      (one) =>
        `        {\n        HIDKeyboardModifierMappingDst = ${one.dst};\n        HIDKeyboardModifierMappingSrc = ${one.src};\n    }`,
    );
    return `(\n${blocks.join(',\n')}\n)\n`;
  }

  sets(): number {
    return this.calls.filter((args) => args[1] === '--set').length;
  }
}

function setUp(granted: TweakNeed[] = ['input-monitoring', 'accessibility']) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const hidutil = new FakeHidutil();
  const caps = { on: false, sets: [] as boolean[], readable: true };
  const logged: string[] = [];
  const combo = comboKeyTweak({
    hidutil: hidutil.run,
    native: () => ({
      capsLockOn: () => (caps.readable ? caps.on : null),
      setCapsLock: (on) => {
        caps.sets.push(on);
        caps.on = on;
        return true;
      },
    }),
    log: (message) => logged.push(message),
  });
  const needs = new Map<TweakNeed, NeedState>(
    granted.map((need) => [need, 'granted']),
  );
  const tweaks = new Tweaks({
    file: path.join(root, String((files += 1)), 'tweaks.json'),
    need: (need) => needs.get(need) ?? 'missing',
    macos: () => '15.0',
    input,
    log: (message) => logged.push(message),
  });
  tweaks.add(combo);
  return { tap, input, hidutil, caps, logged, combo, tweaks, needs };
}

const row = async (t: ReturnType<typeof setUp>) =>
  (await t.tweaks.list()).find((one) => one.id === 'combo-key');

const HOLD_SPARE = {
  id: `${COMBO_OWNER}/hold`,
  hold: SPARE_KEY.key,
  mods: ['ctrl', 'opt', 'cmd'],
  ms: 250,
};

describe('Combo Key', () => {
  test('turned on: the tap holds the spare key, and macOS sends it for Caps Lock', async () => {
    const t = setUp();
    t.caps.on = true;
    await t.tweaks.start();
    await t.tweaks.set({ id: 'combo-key', on: true });
    assert.deepEqual(t.tap.remaps(), [HOLD_SPARE]);
    assert.deepEqual(t.hidutil.mappings, [{ src: CAPS_LOCK, dst: F18 }]);
    // Caps Lock left on couldn't be turned off with its key any more.
    assert.deepEqual(t.caps.sets, [false]);
    assert.deepEqual(t.combo.shown(), { shift: false });
    assert.equal((await row(t))?.running, true);
  });

  test('turning off puts the mapping back as it was, the person’s own too', async () => {
    const t = setUp();
    t.hidutil.mappings = [THEIRS, OTHER];
    await t.tweaks.start();
    await t.tweaks.set({ id: 'combo-key', on: true });
    assert.deepEqual(t.hidutil.mappings, [OTHER, { src: CAPS_LOCK, dst: F18 }]);
    await t.tweaks.set({ id: 'combo-key', on: false });
    assert.deepEqual(t.hidutil.mappings, [OTHER, THEIRS]);
    assert.deepEqual(t.tap.remaps(), []);
    // With nothing else watching, the tap itself stops.
    assert.equal(t.tap.rules, null);
    assert.equal(t.combo.shown(), null);
    // The last thing written is exactly what was there.
    assert.equal(t.hidutil.calls.at(-1)?.[2], keyMappingJson([OTHER, THEIRS]));
  });

  test('the core quitting takes its mapping out, so Caps Lock works without it', async () => {
    const t = setUp();
    await t.tweaks.start();
    await t.tweaks.set({ id: 'combo-key', on: true });
    await t.tweaks.stop();
    assert.deepEqual(t.hidutil.mappings, []);
    assert.deepEqual(t.tap.remaps(), []);
  });

  test('a function key needs no mapping: hidutil is never run', async () => {
    const t = setUp();
    await t.tweaks.start();
    await t.tweaks.set({
      id: 'combo-key',
      on: true,
      options: { key: 'f19', alone: 'original', shift: true },
    });
    assert.deepEqual(t.tap.remaps(), [
      {
        id: `${COMBO_OWNER}/hold`,
        hold: 80,
        mods: ['ctrl', 'opt', 'shift', 'cmd'],
        alone: { key: 80 },
        ms: 250,
      },
    ]);
    assert.deepEqual(t.hidutil.calls, []);
    assert.deepEqual(t.caps.sets, []);
    assert.deepEqual(t.combo.shown(), { shift: true });
    await t.tweaks.set({ id: 'combo-key', on: false });
    assert.deepEqual(t.hidutil.calls, []);
  });

  test('another key chosen: the old mapping goes and the new one comes', async () => {
    const t = setUp();
    await t.tweaks.start();
    await t.tweaks.set({ id: 'combo-key', on: true });
    await t.tweaks.set({
      id: 'combo-key',
      on: true,
      options: { key: 'right-opt', alone: 'escape' },
    });
    assert.deepEqual(t.hidutil.mappings, [{ src: RIGHT_OPT, dst: F18 }]);
    assert.deepEqual(t.tap.remaps(), [{ ...HOLD_SPARE, alone: { key: 53 } }]);
  });

  test('doesn’t start without Input Monitoring or Accessibility, and maps nothing', async () => {
    for (const granted of [
      ['accessibility'],
      ['input-monitoring'],
      [],
    ] as TweakNeed[][]) {
      const t = setUp(granted);
      await t.tweaks.start();
      await t.tweaks.set({ id: 'combo-key', on: true });
      const shown = await row(t);
      assert.equal(shown?.on, true);
      assert.equal(shown?.running, false);
      assert.ok((shown?.missing.length ?? 0) > 0);
      assert.deepEqual(t.hidutil.calls, []);
      assert.equal(t.tap.rules, null);
      // Allowed later: it starts.
      t.needs.set('input-monitoring', 'granted');
      t.needs.set('accessibility', 'granted');
      assert.equal((await row(t))?.running, true);
      assert.deepEqual(t.hidutil.mappings, [{ src: CAPS_LOCK, dst: F18 }]);
      // Taken away again: it stops, and the key is as it was.
      t.needs.set('accessibility', 'missing');
      assert.equal((await row(t))?.running, false);
      assert.deepEqual(t.hidutil.mappings, []);
      assert.equal(t.tap.rules, null);
    }
  });

  test('mappings it can’t read are never written over: it doesn’t start, and holds nothing', async () => {
    const t = setUp();
    t.hidutil.printed = 'something new\n';
    await t.tweaks.start();
    await t.tweaks.set({ id: 'combo-key', on: true });
    const shown = await row(t);
    assert.equal(shown?.on, false);
    assert.equal(shown?.error, STOPPED_WORKING);
    assert.equal(t.hidutil.sets(), 0);
    assert.equal(t.tap.rules, null);
    assert.equal(t.combo.shown(), null);
  });

  test('a mapping macOS refuses leaves the key held by nothing', async () => {
    const t = setUp();
    t.hidutil.failSet = true;
    await t.tweaks.start();
    await t.tweaks.set({ id: 'combo-key', on: true });
    assert.equal((await row(t))?.on, false);
    assert.equal(t.tap.rules, null);
  });

  test('a key another feature already drops is refused, and nothing is mapped', async () => {
    const t = setUp();
    assert.ok(
      t.input.set('other', {
        rules: { swallow: [{ id: 's', key: SPARE_KEY.key }] },
        match: () => {},
      }).ok,
    );
    await t.tweaks.start();
    await t.tweaks.set({ id: 'combo-key', on: true });
    assert.equal((await row(t))?.on, false);
    assert.equal(t.hidutil.calls.length, 0);
    assert.deepEqual(t.tap.remaps(), []);
  });

  test('Caps Lock is left alone where it is off, or can’t be read', async () => {
    const t = setUp();
    t.caps.readable = false;
    await t.tweaks.start();
    await t.tweaks.set({ id: 'combo-key', on: true });
    assert.deepEqual(t.caps.sets, []);
    assert.equal((await row(t))?.running, true);
  });

  test('a mapping that can’t be taken out is logged, and the rule still goes', async () => {
    const t = setUp();
    await t.tweaks.start();
    await t.tweaks.set({ id: 'combo-key', on: true });
    t.hidutil.failSet = true;
    await t.tweaks.set({ id: 'combo-key', on: false });
    assert.equal(t.tap.rules, null);
    assert.ok(t.logged.some((line) => line.includes('couldn’t be taken out')));
  });
});
