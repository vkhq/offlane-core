// SPDX-License-Identifier: GPL-3.0-or-later
// Characters by name while typing, as a tweak running with the one input
// monitor: the list opens on a word the tap follows, its keys are kept from
// that app only while it shows, a pick is put in place through the screen,
// and stopping leaves nothing behind. The tap, the native part, the screen
// and Character Finder are fakes: nothing is typed, shown or pasted.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { InputRules } from '../../../shared/input/rules';
import type { CharacterMatch } from '../../../shared/launcher/characters/search';
import { NAMES_OVERLAY_ID } from '../../../shared/launcher/characters/typing';
import type { Effect } from '../../../shared/launcher/effects';
import type { OverlayView } from '../../../shared/launcher/overlay';
import { CHARACTER_NAMES, TWEAK_SPECS } from '../../../shared/tweaks/catalog';
import { type InputTap, InputMonitor } from '../../../src/input/monitor';
import type { TweakContext } from '../../../src/tweaks';
import {
  characterNamesTweak,
  NAMES_OWNER,
} from '../../../src/tweaks/characterNames';

const NOTES = 'com.apple.Notes';
const MAIL = 'com.apple.mail';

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
  /** The word after the lead, as the tap says it; null once it ended. */
  word(text: string | null, app = NOTES, before = '') {
    this.report?.({
      kind: 'word',
      id: `${NAMES_OWNER}/name`,
      app,
      at: 0,
      ...(text !== null && { text, before }),
    });
  }
  key(id: string, app = NOTES) {
    this.report?.({ kind: 'down', id: `${NAMES_OWNER}/${id}`, app, at: 0 });
  }
  click(x: number, y: number) {
    this.report?.({
      kind: 'down',
      id: `${NAMES_OWNER}/click-0`,
      app: NOTES,
      at: 0,
      x,
      y,
    });
  }
  secure(on: boolean) {
    this.report?.({ kind: 'secure', on });
  }
  /** The ids of the keys it keeps from apps now. */
  kept(): string[] {
    return (this.rules?.swallow ?? []).map((rule) => rule.id);
  }
}

const CHARACTERS: CharacterMatch[] = [
  { character: '👍', plain: '👍', name: 'thumbs up', toned: true },
  { character: '🤔', plain: '🤔', name: 'thinking face', toned: false },
];

function setUp(
  options: {
    caret?: unknown;
    pasteReady?: boolean;
    pasted?: boolean;
    shows?: boolean;
  } = {},
) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const state = {
    shown: [] as OverlayView[],
    hidden: [] as string[],
    press: null as ((itemId: string | null) => void) | null,
    carried: [] as Extract<Effect, { kind: 'expand' }>[],
    used: [] as string[],
    logged: [] as string[],
  };
  const tweak = characterNamesTweak({
    names: {
      find: (name) =>
        CHARACTERS.filter((one) =>
          one.name.split(' ').some((part) => part.startsWith(name)),
        ),
      used: (character) => state.used.push(character),
      pasteReady: () => options.pasteReady ?? true,
      secureInput: () => false,
      carryOut: async (effect) => {
        state.carried.push(effect);
        return options.pasted ?? true;
      },
    },
    native: () => ({
      caretBounds: () =>
        options.caret === undefined
          ? { x: 100, y: 200, width: 1, height: 16 }
          : options.caret,
      pointerLocation: () => ({ x: 5, y: 6 }),
    }),
    overlay: (view, onPress) => {
      state.shown.push(view);
      state.press = onPress;
      return options.shows ?? true;
    },
    hideOverlay: (id) => state.hidden.push(id),
    log: (message) => state.logged.push(message),
  });
  const failures: unknown[] = [];
  const ctx: TweakContext = {
    options: () => ({}),
    failed: (error) => failures.push(error),
    input,
  };
  return { tap, input, tweak, ctx, state, failures };
}

describe('Characters by Name', () => {
  test('is listed with the keyboard tweaks, needing what it uses', () => {
    assert.ok(TWEAK_SPECS.includes(CHARACTER_NAMES));
    assert.deepEqual(CHARACTER_NAMES.needs, [
      'input-monitoring',
      'accessibility',
    ]);
  });

  test('refuses to start without an input monitor', () => {
    const { tweak, ctx } = setUp();
    assert.throws(() => tweak.start({ ...ctx, input: null }));
  });

  test('follows the word, and keeps no key until the list shows', () => {
    const { tap, tweak, ctx } = setUp();
    tweak.start(ctx);
    assert.deepEqual(
      tap.rules?.words?.map((rule) => rule.lead),
      [':'],
    );
    assert.deepEqual(tap.kept(), []);
    // One letter: nothing shows, no key is kept.
    tap.word('t');
    assert.equal(tweak.state(), null);
    assert.deepEqual(tap.kept(), []);
  });

  test('opens under the caret, and keeps its keys from that app only', () => {
    const { tap, tweak, ctx, state } = setUp();
    tweak.start(ctx);
    tap.word('th');
    const view = state.shown.at(-1);
    assert.equal(view?.id, NAMES_OVERLAY_ID);
    assert.deepEqual(view?.place, {
      frame: { x: 100, y: 220, width: 280, height: 68 },
    });
    assert.equal(tap.kept().length, 6);
    for (const rule of tap.rules?.swallow ?? []) {
      assert.deepEqual(rule.apps, { only: [NOTES] });
    }
  });

  test('by the pointer where the app doesn’t say where its caret is', () => {
    const { tap, tweak, ctx, state } = setUp({ caret: null });
    tweak.start(ctx);
    tap.word('th');
    const place = state.shown.at(-1)?.place;
    assert.ok(place && 'frame' in place);
    assert.ok(place.frame.x > 5 && place.frame.y > 6);
  });

  test('↓ then ↵ puts the selected character in place of what was typed', async () => {
    const { tap, tweak, ctx, state } = setUp();
    tweak.start(ctx);
    tap.word('th');
    tap.key('down');
    assert.equal(tweak.state()?.selected, 1);
    tap.key('return');
    await tweak.settled();
    assert.deepEqual(state.carried, [
      { kind: 'expand', erase: 3, content: { text: '🤔' } },
    ]);
    assert.deepEqual(state.used, ['🤔']);
    assert.deepEqual(state.hidden, [NAMES_OVERLAY_ID]);
    // The keys go back to the app.
    assert.deepEqual(tap.kept(), []);
    assert.equal(tweak.state(), null);
  });

  test('a row pressed on the list is picked', async () => {
    const { tap, tweak, ctx, state } = setUp();
    tweak.start(ctx);
    tap.word('th');
    // The tap sees the click on the list first: it doesn't close it.
    tap.click(120, 240);
    assert.notEqual(tweak.state(), null);
    state.press?.('row-0');
    await tweak.settled();
    assert.deepEqual(state.carried.at(-1)?.content, { text: '👍' });
  });

  test('a click away, Esc or a space closes it, and nothing is put in place', async () => {
    for (const close of [
      (tap: FakeTap) => tap.click(0, 0),
      (tap: FakeTap) => tap.key('escape'),
      (tap: FakeTap) => tap.word(null),
    ]) {
      const { tap, tweak, ctx, state } = setUp();
      tweak.start(ctx);
      tap.word('th');
      close(tap);
      await tweak.settled();
      assert.equal(tweak.state(), null);
      assert.deepEqual(state.hidden, [NAMES_OVERLAY_ID]);
      assert.deepEqual(state.carried, []);
      assert.deepEqual(tap.kept(), []);
    }
  });

  test('a key kept in another app picks nothing there', async () => {
    const { tap, tweak, ctx, state } = setUp();
    tweak.start(ctx);
    tap.word('th');
    tap.key('return', MAIL);
    await tweak.settled();
    assert.deepEqual(state.carried, []);
    assert.equal(tweak.state(), null);
  });

  test('not after a digit, and not inside a link', () => {
    const { tap, tweak, ctx, state } = setUp();
    tweak.start(ctx);
    tap.word('th', NOTES, '10');
    tap.word('th', NOTES, 'https://x.org/(');
    assert.deepEqual(state.shown, []);
    assert.deepEqual(tap.kept(), []);
  });

  test('Secure Input closes it', () => {
    const { tap, tweak, ctx, state } = setUp();
    tweak.start(ctx);
    tap.word('th');
    tap.secure(true);
    assert.equal(tweak.state(), null);
    assert.deepEqual(state.hidden, [NAMES_OVERLAY_ID]);
    assert.deepEqual(tap.kept(), []);
  });

  test('puts nothing in place where keys can’t be pressed', async () => {
    const { tap, tweak, ctx, state } = setUp({ pasteReady: false });
    tweak.start(ctx);
    tap.word('th');
    tap.key('tab');
    await tweak.settled();
    assert.deepEqual(state.carried, []);
    assert.deepEqual(state.used, []);
  });

  test('a character the screen couldn’t paste isn’t remembered as used', async () => {
    const { tap, tweak, ctx, state } = setUp({ pasted: false });
    tweak.start(ctx);
    tap.word('th');
    tap.key('return');
    await tweak.settled();
    assert.equal(state.carried.length, 1);
    assert.deepEqual(state.used, []);
  });

  test('with no screen to show it, no keys are kept', () => {
    const { tap, tweak, ctx } = setUp({ shows: false });
    tweak.start(ctx);
    tap.word('th');
    assert.equal(tweak.state(), null);
    assert.deepEqual(tap.kept(), []);
  });

  test('stopping takes the list and every rule away', async () => {
    const { tap, input, tweak, ctx, state } = setUp();
    tweak.start(ctx);
    tap.word('th');
    tweak.stop();
    assert.deepEqual(state.hidden, [NAMES_OVERLAY_ID]);
    assert.equal(tweak.state(), null);
    assert.equal(tap.rules, null);
    assert.equal(input.status().running, false);
    // A pick already on its way is dropped.
    const again = setUp();
    again.tweak.start(again.ctx);
    again.tap.word('th');
    again.tap.key('return');
    again.tweak.stop();
    await again.tweak.settled();
    assert.deepEqual(again.state.carried, []);
  });
});
