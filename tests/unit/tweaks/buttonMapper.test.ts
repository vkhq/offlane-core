// SPDX-License-Identifier: GPL-3.0-or-later
// Button Mapper: what its settings give the input monitor, what a press of
// each button does in a given app, and how it starts and stops under
// Tweaks. The tap and the native part are fakes, and macOS's permissions
// are a table: no event tap is made, no key is pressed and nothing is
// asked of the real Mac. How the tap carries out its rules is played
// through the C++ engine in tests/unit/inputEngine.test.ts.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  type InputRules,
  LEFT_BUTTON,
  mergeRules,
  rulesChange,
} from '../../../shared/input/rules';
import { deepLinkFor } from '../../../shared/launcher/deepLink';
import { checkForm } from '../../../shared/launcher/views';
import { BUTTON_MAPPER, TWEAK_SPECS } from '../../../shared/tweaks/catalog';
import {
  BACK_FORWARD,
  backForwardStroke,
  BUTTON_MAPPER_OPTIONS,
  buttonEffect,
  buttonMapperPart,
  buttonOfRule,
  commandOf,
  DEFAULT_BACK_FORWARD,
  MAPPED_BUTTONS,
  readButtonMap,
  SPACE_STROKES,
} from '../../../shared/tweaks/buttonMapper';
import { optionsOf } from '../../../shared/tweaks/decide';
import type { NeedState, TweakNeed } from '../../../shared/tweaks/types';
import { InputMonitor, type InputTap } from '../../../src/input/monitor';
import { STOPPED_WORKING, Tweaks } from '../../../src/tweaks';
import {
  BUTTON_MAPPER_OWNER,
  type ButtonMapperNative,
  buttonMapperTweak,
} from '../../../src/tweaks/buttonMapper';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'button-mapper-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

/** ⌘[ and ⌘], by virtual key code. */
const CMD_LEFT_BRACKET = { key: 33, mods: ['cmd'] };
const CMD_RIGHT_BRACKET = { key: 30, mods: ['cmd'] };

/** The settings as they start. */
const defaults = () => optionsOf(BUTTON_MAPPER, undefined);

describe('its settings', () => {
  test('it is listed, needs what dropping a click and pressing keys need, and its settings are a valid form', () => {
    assert.ok(TWEAK_SPECS.includes(BUTTON_MAPPER));
    assert.equal(BUTTON_MAPPER.group, 'mouse');
    assert.deepEqual(BUTTON_MAPPER.needs, [
      'input-monitoring',
      'accessibility',
    ]);
    const values = Object.fromEntries(
      BUTTON_MAPPER_OPTIONS.map((field) => [field.id, field.value]),
    );
    assert.ok(checkForm(BUTTON_MAPPER_OPTIONS, values));
  });

  test('neither the left nor the right button can be mapped', () => {
    for (const { button } of MAPPED_BUTTONS) {
      assert.ok(button > 1, String(button));
    }
  });

  test('as they start, the back and forward buttons go back and forward, and the rest are left alone', () => {
    const { buttons, unread } = readButtonMap(defaults());
    assert.deepEqual(unread, []);
    assert.deepEqual(buttons, [
      { button: 3, task: { type: 'back' } },
      { button: 4, task: { type: 'forward' } },
    ]);
  });

  test('each task is read', () => {
    const { buttons } = readButtonMap({
      ...defaults(),
      middle: 'mission-control',
      back: 'space-left',
      forward: 'space-right',
      button6: 'shortcut',
      button6Shortcut: 'Control+Alt+Right',
      button7: 'command',
      button7Command: deepLinkFor('command:system-sleep'),
    });
    assert.deepEqual(buttons, [
      { button: 2, task: { type: 'mission-control' } },
      { button: 3, task: { type: 'space', direction: 'left' } },
      { button: 4, task: { type: 'space', direction: 'right' } },
      {
        button: 5,
        task: { type: 'shortcut', stroke: { key: 124, mods: ['ctrl', 'opt'] } },
      },
      { button: 6, task: { type: 'command', itemId: 'command:system-sleep' } },
    ]);
  });

  test('a shortcut or command that can’t be read leaves its button alone, and is named', () => {
    const { buttons, unread } = readButtonMap({
      ...defaults(),
      middle: 'shortcut',
      middleShortcut: 'Shift+A',
      button6: 'shortcut',
      button6Shortcut: '',
      button7: 'command',
      button7Command: 'https://example.com/',
      back: 'jump',
    });
    assert.deepEqual(unread, [
      'middleShortcut',
      'button6Shortcut',
      'button7Command',
    ]);
    // Only the forward button, still as it starts.
    assert.deepEqual(buttons, [{ button: 4, task: { type: 'forward' } }]);
  });

  test('a command is a link as Copy Deep Link gives it, or an item’s id', () => {
    assert.equal(
      commandOf(deepLinkFor('app:com.apple.Notes')),
      'app:com.apple.Notes',
    );
    assert.equal(commandOf(' command:system-sleep '), 'command:system-sleep');
    for (const bad of [
      '',
      '   ',
      'offlane://run/',
      'offlane://open/x',
      'https://example.com',
      'two words',
      'a/b',
      'a\\b',
      'a?b',
      'x\u0000',
      'x'.repeat(2000),
      42,
      null,
      undefined,
    ]) {
      assert.equal(commandOf(bad), null, String(bad));
    }
  });
});

describe('the rules it gives the monitor', () => {
  test('each mapped button is dropped, with no modifiers held, and the rules pass the checker', () => {
    const { buttons } = readButtonMap({
      ...defaults(),
      middle: 'mission-control',
    });
    const part = buttonMapperPart(buttons);
    assert.deepEqual(part, {
      buttons: [
        { id: 'button-2', button: 2, drop: true },
        { id: 'button-3', button: 3, drop: true },
        { id: 'button-4', button: 4, drop: true },
      ],
    });
    const merged = mergeRules(new Map([[BUTTON_MAPPER_OWNER, part]]));
    assert.ok(merged.ok);
    assert.ok(rulesChange(merged.value));
    assert.ok(
      merged.value.mouse.buttons.every((r) => r.button !== LEFT_BUTTON),
    );
  });

  test('a matched id is read back as its button, and nothing else is', () => {
    assert.equal(buttonOfRule('button-3'), 3);
    assert.equal(buttonOfRule('button-6'), 6);
    for (const bad of [
      'button-0',
      'button-1',
      'button-9',
      'button-',
      'x',
      'button-3x',
    ]) {
      assert.equal(buttonOfRule(bad), null, bad);
    }
  });

  test('another feature dropping the same button is refused', () => {
    const merged = mergeRules(
      new Map([
        ['other', { buttons: [{ id: 'b', button: 3, drop: true }] }],
        [
          BUTTON_MAPPER_OWNER,
          buttonMapperPart(readButtonMap(defaults()).buttons),
        ],
      ]),
    );
    assert.equal(merged.ok, false);
  });
});

describe('back and forward', () => {
  test('an app in the table gets its own shortcuts', () => {
    assert.deepEqual(backForwardStroke('com.apple.dt.Xcode', 'back'), {
      key: 123,
      mods: ['ctrl', 'cmd'],
    });
    assert.deepEqual(backForwardStroke('com.apple.dt.Xcode', 'forward'), {
      key: 124,
      mods: ['ctrl', 'cmd'],
    });
    assert.deepEqual(
      backForwardStroke('com.apple.finder', 'back'),
      CMD_LEFT_BRACKET,
    );
    assert.deepEqual(
      backForwardStroke('com.apple.Safari', 'forward'),
      CMD_RIGHT_BRACKET,
    );
  });

  test('unknown apps are sent ⌘[ and ⌘]', () => {
    for (const app of [
      'com.example.unknown',
      '',
      'toString',
      '__proto__',
      'constructor',
    ]) {
      assert.deepEqual(backForwardStroke(app, 'back'), CMD_LEFT_BRACKET, app);
      assert.deepEqual(
        backForwardStroke(app, 'forward'),
        CMD_RIGHT_BRACKET,
        app,
      );
    }
    assert.deepEqual(DEFAULT_BACK_FORWARD.back, CMD_LEFT_BRACKET);
  });

  test('every entry in the table is a key with modifiers a Mac can press', () => {
    for (const [app, { back, forward }] of Object.entries(BACK_FORWARD)) {
      for (const stroke of [back, forward]) {
        assert.ok(
          Number.isInteger(stroke.key) && stroke.key >= 0 && stroke.key < 128,
          app,
        );
        assert.ok(stroke.mods.length > 0, app);
      }
      assert.notDeepEqual(back, forward, app);
    }
  });
});

describe('what a press does', () => {
  const app = 'com.example.app';

  test('each task, with no password being typed', () => {
    assert.deepEqual(buttonEffect({ type: 'back' }, app, false), {
      type: 'press',
      stroke: CMD_LEFT_BRACKET,
    });
    assert.deepEqual(
      buttonEffect({ type: 'forward' }, 'com.apple.dt.Xcode', false),
      {
        type: 'press',
        stroke: { key: 124, mods: ['ctrl', 'cmd'] },
      },
    );
    assert.deepEqual(buttonEffect({ type: 'mission-control' }, app, false), {
      type: 'mission-control',
    });
    assert.deepEqual(
      buttonEffect({ type: 'space', direction: 'left' }, app, false),
      {
        type: 'press',
        stroke: SPACE_STROKES.left,
      },
    );
    assert.deepEqual(SPACE_STROKES.right, { key: 124, mods: ['ctrl'] });
    const stroke = { key: 17, mods: ['cmd' as const] };
    assert.deepEqual(buttonEffect({ type: 'shortcut', stroke }, app, false), {
      type: 'press',
      stroke,
    });
    assert.deepEqual(
      buttonEffect({ type: 'command', itemId: 'command:x' }, app, false),
      {
        type: 'run',
        itemId: 'command:x',
      },
    );
  });

  test('under Secure Input no key lands in the field, but Spaces, Mission Control and commands still go', () => {
    const refused = { type: 'refused', why: 'secure-input' };
    assert.deepEqual(buttonEffect({ type: 'back' }, app, true), refused);
    assert.deepEqual(buttonEffect({ type: 'forward' }, app, true), refused);
    assert.deepEqual(
      buttonEffect(
        { type: 'shortcut', stroke: { key: 0, mods: ['opt'] } },
        app,
        true,
      ),
      refused,
    );
    assert.equal(
      buttonEffect({ type: 'space', direction: 'right' }, app, true).type,
      'press',
    );
    assert.equal(
      buttonEffect({ type: 'mission-control' }, app, true).type,
      'mission-control',
    );
    assert.equal(
      buttonEffect({ type: 'command', itemId: 'command:x' }, app, true).type,
      'run',
    );
  });
});

// ---- As a tweak

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess(what: 'listen' | 'post') {
    return this.access[what];
  }
  startInputTap(rules: string, report: (report: unknown) => void) {
    this.rules = JSON.parse(rules) as InputRules;
    this.report = report;
    return true;
  }
  setInputRules(rules: string) {
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
    this.report = null;
  }
  /** A mapped button going down or up in an app, as the tap says it. */
  button(button: number, kind: 'down' | 'up', app = 'com.example.app') {
    this.report?.({
      kind,
      id: `${BUTTON_MAPPER_OWNER}/button-${button}`,
      app,
      at: 1,
      x: 10,
      y: 20,
    });
  }
}

class FakeNative implements Required<ButtonMapperNative> {
  pressed: { key: number; mods: string[] }[] = [];
  missionControl = 0;
  secure = false;
  posts = true;
  pressShortcut(key: number, mods: string[]) {
    this.pressed.push({ key, mods });
    return this.posts;
  }
  openMissionControl() {
    this.missionControl++;
    return true;
  }
  secureInput() {
    return this.secure;
  }
}

function setUp(
  options: {
    needs?: Partial<Record<TweakNeed, NeedState>>;
    native?: ButtonMapperNative | null;
    run?: ((itemId: string) => Promise<void>) | null;
  } = {},
) {
  const tap = new FakeTap();
  const native = new FakeNative();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const logged: string[] = [];
  const ran: string[] = [];
  const tweaks = new Tweaks({
    file: path.join(root, String((files += 1)), 'tweaks.json'),
    need: (need) => options.needs?.[need] ?? 'granted',
    macos: () => '15.0',
    input,
    log: () => {},
  });
  tweaks.add(
    buttonMapperTweak({
      native: () => (options.native === undefined ? native : options.native),
      ...(options.run !== null && {
        run:
          options.run ??
          (async (itemId) => {
            ran.push(itemId);
          }),
      }),
      log: (message) => logged.push(message),
    }),
  );
  return { tap, native, input, tweaks, logged, ran };
}

/** Lets the promises already made settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('as a tweak', () => {
  test('off, no button is kept and no tap runs', async () => {
    const { tap, tweaks } = setUp();
    await tweaks.start();
    assert.equal(tap.rules, null);
    assert.equal(tweaks.isRunning(BUTTON_MAPPER.id), false);
  });

  test('on, the back and forward buttons go back and forward in the app in front', async () => {
    const { tap, native, tweaks } = setUp();
    await tweaks.start();
    await tweaks.set({ id: BUTTON_MAPPER.id, on: true });
    assert.ok(tweaks.isRunning(BUTTON_MAPPER.id));
    assert.deepEqual(
      tap.rules?.mouse.buttons.map((rule) => [rule.id, rule.button, rule.drop]),
      [
        [`${BUTTON_MAPPER_OWNER}/button-3`, 3, true],
        [`${BUTTON_MAPPER_OWNER}/button-4`, 4, true],
      ],
    );
    tap.button(3, 'down');
    // A dropped button is said going up too: nothing more is done.
    tap.button(3, 'up');
    tap.button(4, 'down', 'com.apple.dt.Xcode');
    assert.deepEqual(native.pressed, [
      CMD_LEFT_BRACKET,
      { key: 124, mods: ['ctrl', 'cmd'] },
    ]);
  });

  test('Mission Control, a Space and a command, each from its own button', async () => {
    const { tap, native, tweaks, ran } = setUp();
    await tweaks.start();
    await tweaks.set({
      id: BUTTON_MAPPER.id,
      on: true,
      options: {
        middle: 'mission-control',
        back: 'space-right',
        forward: 'command',
        forwardCommand: deepLinkFor('command:system-sleep'),
      },
    });
    tap.button(2, 'down');
    tap.button(3, 'down');
    tap.button(4, 'down');
    await settle();
    assert.equal(native.missionControl, 1);
    assert.deepEqual(native.pressed, [{ key: 124, mods: ['ctrl'] }]);
    assert.deepEqual(ran, ['command:system-sleep']);
  });

  test('while a password is typed, nothing is pressed for it', async () => {
    const { tap, native, tweaks } = setUp();
    await tweaks.start();
    await tweaks.set({ id: BUTTON_MAPPER.id, on: true });
    native.secure = true;
    tap.button(3, 'down');
    tap.button(4, 'down');
    assert.deepEqual(native.pressed, []);
    native.secure = false;
    tap.button(3, 'down');
    assert.equal(native.pressed.length, 1);
  });

  test('a command that can’t run, or no launcher to run it, is logged and nothing more', async () => {
    const failing = setUp({
      run: () => Promise.reject(new Error('That link doesn’t run anything')),
    });
    const options = {
      back: 'command',
      backCommand: 'command:system-sleep',
    };
    await failing.tweaks.start();
    await failing.tweaks.set({ id: BUTTON_MAPPER.id, on: true, options });
    failing.tap.button(3, 'down');
    await settle();
    assert.ok(failing.logged.some((line) => line.includes('couldn’t run')));
    assert.ok(failing.tweaks.isRunning(BUTTON_MAPPER.id));

    const none = setUp({ run: null });
    await none.tweaks.start();
    await none.tweaks.set({ id: BUTTON_MAPPER.id, on: true, options });
    none.tap.button(3, 'down');
    await settle();
    assert.ok(none.logged.some((line) => line.includes('no launcher')));
    assert.ok(none.tweaks.isRunning(BUTTON_MAPPER.id));
  });

  test('a shortcut macOS doesn’t take is logged, and the tweak keeps running', async () => {
    const { tap, native, tweaks, logged } = setUp();
    native.posts = false;
    await tweaks.start();
    await tweaks.set({ id: BUTTON_MAPPER.id, on: true });
    tap.button(3, 'down');
    assert.ok(logged.some((line) => line.includes('couldn’t be pressed')));
    assert.ok(tweaks.isRunning(BUTTON_MAPPER.id));
  });

  test('a shortcut that can’t be read leaves that button to the app', async () => {
    const { tap, tweaks, logged } = setUp();
    await tweaks.start();
    await tweaks.set({
      id: BUTTON_MAPPER.id,
      on: true,
      options: { middle: 'shortcut', middleShortcut: '' },
    });
    assert.deepEqual(
      tap.rules?.mouse.buttons.map((rule) => rule.button),
      [3, 4],
    );
    assert.ok(logged.some((line) => line.includes('middleShortcut')));
  });

  test('missing what it needs from macOS, it doesn’t start', async () => {
    for (const need of ['input-monitoring', 'accessibility'] as const) {
      const { tap, tweaks } = setUp({ needs: { [need]: 'missing' } });
      await tweaks.start();
      const row = await tweaks.set({ id: BUTTON_MAPPER.id, on: true });
      assert.equal(row.on, true);
      assert.equal(row.running, false);
      assert.deepEqual(row.missing, [need]);
      assert.equal(tap.rules, null);
    }
  });

  test('a native part without the calls it needs turns it off, saying so', async () => {
    for (const native of [null, {} as ButtonMapperNative]) {
      const { tap, tweaks } = setUp({ native });
      await tweaks.start();
      const row = await tweaks.set({ id: BUTTON_MAPPER.id, on: true });
      assert.equal(row.running, false);
      assert.equal(row.on, false);
      assert.equal(row.error, STOPPED_WORKING);
      assert.equal(tap.rules, null);
    }
  });

  test('a button another feature already keeps is refused, and nothing is left kept', async () => {
    const { tap, input, tweaks } = setUp();
    await tweaks.start();
    assert.ok(
      input.set('other', {
        rules: { buttons: [{ id: 'b', button: 4, drop: true }] },
        match: () => {},
      }).ok,
    );
    const row = await tweaks.set({ id: BUTTON_MAPPER.id, on: true });
    assert.equal(row.running, false);
    assert.equal(row.error, STOPPED_WORKING);
    assert.deepEqual(
      tap.rules?.mouse.buttons.map((rule) => rule.id),
      ['other/b'],
    );
  });

  test('turned off, its rules go, and a press said late does nothing', async () => {
    const { tap, native, tweaks } = setUp();
    await tweaks.start();
    await tweaks.set({ id: BUTTON_MAPPER.id, on: true });
    const report = tap.report;
    await tweaks.set({ id: BUTTON_MAPPER.id, on: false });
    assert.equal(tap.rules, null);
    report?.({
      kind: 'down',
      id: `${BUTTON_MAPPER_OWNER}/button-3`,
      app: 'x',
      at: 1,
      x: 0,
      y: 0,
    });
    assert.deepEqual(native.pressed, []);
  });

  test('new settings start it again with the new rules', async () => {
    const { tap, tweaks } = setUp();
    await tweaks.start();
    await tweaks.set({ id: BUTTON_MAPPER.id, on: true });
    await tweaks.set({
      id: BUTTON_MAPPER.id,
      on: true,
      options: { back: 'none', forward: 'none', middle: 'mission-control' },
    });
    assert.deepEqual(
      tap.rules?.mouse.buttons.map((rule) => rule.button),
      [2],
    );
    // Every button left alone: nothing is watched, so no tap runs.
    await tweaks.set({
      id: BUTTON_MAPPER.id,
      on: true,
      options: { middle: 'none' },
    });
    assert.equal(tap.rules, null);
  });
});
