// SPDX-License-Identifier: GPL-3.0-or-later
// The Double-Click Filter and the Key Chatter Filter: what their settings
// give the input monitor, and how they start and stop under Tweaks. The
// tap is a fake, and macOS's permissions are a table: no event tap is
// made, and nothing is asked of the real Mac.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { checkForm } from '../../../shared/launcher/views';
import {
  type InputRules,
  INPUT_LIMITS,
  mergeRules,
} from '../../../shared/input/rules';
import {
  CLICK_CHATTER_FILTER,
  KEY_CHATTER_FILTER,
  TWEAK_SPECS,
} from '../../../shared/tweaks/catalog';
import {
  CHATTER_MS_CHOICES,
  CLICK_CHATTER_MS,
  clickChatterPart,
  KEY_CHATTER_MS,
  keyChatterPart,
  readChatterMs,
} from '../../../shared/tweaks/chatter';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { InputMonitor, type InputTap } from '../../../src/input/monitor';
import { Tweaks } from '../../../src/tweaks';
import {
  CLICK_CHATTER_OWNER,
  clickChatterFilterTweak,
  KEY_CHATTER_OWNER,
  keyChatterFilterTweak,
} from '../../../src/tweaks/chatterFilters';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'chatter-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  rules: InputRules | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess(what: 'listen' | 'post') {
    return this.access[what];
  }
  startInputTap(rules: string) {
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  setInputRules(rules: string) {
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
  }
}

describe('what the settings give the tap', () => {
  test('every time offered is one the tap takes', () => {
    for (const ms of CHATTER_MS_CHOICES) {
      assert.ok(ms >= INPUT_LIMITS.chatterMs.min);
      assert.ok(ms <= INPUT_LIMITS.chatterMs.max);
    }
    assert.ok(
      (CHATTER_MS_CHOICES as readonly number[]).includes(CLICK_CHATTER_MS),
    );
    assert.ok(
      (CHATTER_MS_CHOICES as readonly number[]).includes(KEY_CHATTER_MS),
    );
  });

  test('a time not offered falls back to where the filter starts', () => {
    assert.equal(readChatterMs('100', 80), 100);
    for (const bad of ['20', '151', '75', '', 'soon', 100, null, undefined]) {
      assert.equal(readChatterMs(bad, 80), 80, String(bad));
    }
  });

  test('the click filter takes the left button, or every button', () => {
    assert.deepEqual(clickChatterPart({ ms: '50', buttons: 'left' }), {
      buttonChatter: [{ id: 'button-0', button: 0, ms: 50 }],
    });
    const all = clickChatterPart({ ms: '150', buttons: 'all' });
    assert.equal(all.buttonChatter?.length, INPUT_LIMITS.button + 1);
    assert.ok(all.buttonChatter?.every((rule) => rule.ms === 150));
    // Its rules pass the checker as they are.
    assert.ok(mergeRules(new Map([[CLICK_CHATTER_OWNER, all]])).ok);
    // Settings it can't read start it as it starts.
    assert.deepEqual(clickChatterPart({}), {
      buttonChatter: [{ id: 'button-0', button: 0, ms: CLICK_CHATTER_MS }],
    });
  });

  test('the key filter takes every key with one time', () => {
    assert.deepEqual(keyChatterPart({ ms: '30' }), {
      keyChatter: [{ id: 'keys', ms: 30 }],
    });
    assert.deepEqual(keyChatterPart({ ms: 'x' }), {
      keyChatter: [{ id: 'keys', ms: KEY_CHATTER_MS }],
    });
  });

  test('both are listed, need what dropping input needs, and their settings are a valid form', () => {
    for (const spec of [CLICK_CHATTER_FILTER, KEY_CHATTER_FILTER]) {
      assert.ok(TWEAK_SPECS.includes(spec));
      assert.deepEqual(spec.needs, ['input-monitoring', 'accessibility']);
      const values = Object.fromEntries(
        (spec.options ?? []).map((field) => [field.id, field.value]),
      );
      assert.ok(checkForm(spec.options ?? [], values));
    }
  });
});

function setUp(needs: Partial<Record<TweakNeed, NeedState>> = {}) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const tweaks = new Tweaks({
    file: path.join(root, String((files += 1)), 'tweaks.json'),
    need: (need) => needs[need] ?? 'granted',
    macos: () => '15.0',
    input,
    log: () => {},
  });
  tweaks.add(keyChatterFilterTweak());
  tweaks.add(clickChatterFilterTweak());
  return { tap, input, tweaks };
}

describe('as tweaks', () => {
  test('off, nothing is filtered and no tap runs', async () => {
    const { tap, tweaks } = setUp();
    await tweaks.start();
    assert.equal(tap.rules, null);
  });

  test('on, the tap gets the filter; off again, it is gone', async () => {
    const { tap, tweaks, input } = setUp();
    await tweaks.start();
    await tweaks.set({ id: KEY_CHATTER_FILTER.id, on: true });
    assert.deepEqual(tap.rules?.chatter, {
      keys: [{ id: `${KEY_CHATTER_OWNER}/keys`, ms: KEY_CHATTER_MS }],
      buttons: [],
    });
    await tweaks.set({ id: CLICK_CHATTER_FILTER.id, on: true });
    assert.equal(tap.rules?.chatter?.buttons.length, 1);
    await tweaks.set({ id: KEY_CHATTER_FILTER.id, on: false });
    assert.deepEqual(tap.rules?.chatter?.keys, []);
    assert.equal(tap.rules?.chatter?.buttons.length, 1);
    await tweaks.set({ id: CLICK_CHATTER_FILTER.id, on: false });
    // Nothing left to watch: the tap stops, and nothing of it is left.
    assert.equal(tap.rules, null);
    assert.equal(input.status().running, false);
  });

  test('a new time takes effect at once', async () => {
    const { tap, tweaks } = setUp();
    await tweaks.start();
    await tweaks.set({ id: CLICK_CHATTER_FILTER.id, on: true });
    await tweaks.set({
      id: CLICK_CHATTER_FILTER.id,
      on: true,
      options: { ms: '150', buttons: 'all' },
    });
    const buttons = tap.rules?.chatter?.buttons ?? [];
    assert.equal(buttons.length, INPUT_LIMITS.button + 1);
    assert.ok(buttons.every((rule) => rule.ms === 150));
  });

  test('a time the pane doesn’t offer is refused, and nothing changes', async () => {
    const { tap, tweaks } = setUp();
    await tweaks.start();
    await tweaks.set({ id: KEY_CHATTER_FILTER.id, on: true });
    await assert.rejects(
      tweaks.set({ id: KEY_CHATTER_FILTER.id, on: true, options: { ms: '5' } }),
      /can’t be that/,
    );
    assert.equal(tap.rules?.chatter?.keys[0]?.ms, KEY_CHATTER_MS);
  });

  test('without Accessibility it stays on but doesn’t start, and says what it is missing', async () => {
    const { tap, tweaks } = setUp({ accessibility: 'missing' });
    await tweaks.start();
    const row = await tweaks.set({ id: CLICK_CHATTER_FILTER.id, on: true });
    assert.equal(row.on, true);
    assert.equal(row.running, false);
    assert.deepEqual(row.missing, ['accessibility']);
    assert.equal(tap.rules, null);
  });

  test('without a tap it can’t start, is turned off, and says so', async () => {
    const tweaks = new Tweaks({
      file: path.join(root, String((files += 1)), 'tweaks.json'),
      need: () => 'granted',
      macos: () => '15.0',
      input: null,
      log: () => {},
    });
    tweaks.add(keyChatterFilterTweak());
    await tweaks.start();
    const row = await tweaks.set({ id: KEY_CHATTER_FILTER.id, on: true });
    assert.equal(row.running, false);
    assert.equal(row.on, false);
    assert.ok(row.error);
  });

  test('the core quitting takes every filter away', async () => {
    const { tap, tweaks } = setUp();
    await tweaks.start();
    await tweaks.set({ id: KEY_CHATTER_FILTER.id, on: true });
    await tweaks.set({ id: CLICK_CHATTER_FILTER.id, on: true });
    await tweaks.stop();
    assert.equal(tap.rules, null);
  });
});
