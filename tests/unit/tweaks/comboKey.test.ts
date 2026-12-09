// SPDX-License-Identifier: GPL-3.0-or-later
// Combo Key's decisions: the keys it can be, the input monitor's rule, what
// it does pressed alone, the key mapping macOS is given and how it is put
// back, and how a hotkey made of its modifiers is shown.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkInputRules,
  emptyInputRules,
  mergeRules,
  type RulesPart,
} from '../../../shared/input/rules';
import { formatAccelerator } from '../../../shared/launcher/hotkey';
import { COMBO_KEY } from '../../../shared/tweaks/catalog';
import {
  COMBO_SOURCES,
  comboMapping,
  comboRule,
  comboRulesPart,
  heldKey,
  keyMappingJson,
  readComboSettings,
  readKeyMappings,
  SPARE_KEY,
  withCombo,
  withoutCombo,
} from '../../../shared/tweaks/comboKey';
import { optionsOf } from '../../../shared/tweaks/decide';

const CAPS_LOCK = 0x7_0000_0039;
const RIGHT_CMD = 0x7_0000_00e7;
const F18 = 0x7_0000_006d;
const ESCAPE = 53;

describe('Combo Key’s settings and rule', () => {
  test('starts as Caps Lock standing for ⌃⌥⌘, doing nothing alone', () => {
    const settings = readComboSettings(optionsOf(COMBO_KEY, undefined));
    assert.deepEqual(settings, {
      source: 'caps-lock',
      shift: false,
      alone: 'nothing',
    });
    assert.deepEqual(comboRule(settings), {
      id: 'hold',
      hold: SPARE_KEY.key,
      mods: ['ctrl', 'opt', 'cmd'],
      ms: 250,
    });
  });

  test('settings it doesn’t know are read as it starts', () => {
    assert.deepEqual(
      readComboSettings({ key: 'left-cmd', shift: 'yes', alone: 'beep' }),
      { source: 'caps-lock', shift: false, alone: 'nothing' },
    );
  });

  test('with ⇧, it stands for all four', () => {
    const rule = comboRule(
      readComboSettings({ key: 'f19', shift: true, alone: 'nothing' }),
    );
    assert.deepEqual(rule.mods, ['ctrl', 'opt', 'shift', 'cmd']);
    assert.equal(rule.hold, 80);
  });

  test('alone: Escape, Caps Lock again, the function key itself, or nothing for a modifier', () => {
    const alone = (key: string, choice: string) =>
      comboRule(readComboSettings({ key, alone: choice })).alone;
    assert.deepEqual(alone('right-opt', 'escape'), { key: ESCAPE });
    assert.equal(alone('caps-lock', 'original'), 'caps-lock');
    assert.deepEqual(alone('f13', 'original'), { key: 105 });
    // A modifier pressed alone means nothing to macOS.
    assert.equal(alone('right-cmd', 'original'), undefined);
    assert.equal(alone('caps-lock', 'nothing'), undefined);
  });

  test('every key it can be makes a rule the input monitor takes', () => {
    for (const source of COMBO_SOURCES) {
      for (const alone of ['nothing', 'original', 'escape']) {
        for (const shift of [false, true]) {
          const rules = {
            ...emptyInputRules(),
            remaps: [
              comboRule(readComboSettings({ key: source, shift, alone })),
            ],
          };
          const checked = checkInputRules(rules);
          assert.ok(
            checked.ok,
            `${source} ${alone}: ${String(!checked.ok && checked.error)}`,
          );
        }
      }
    }
  });

  test('a function key is held as it is; the others as the spare key, mapped by macOS', () => {
    assert.equal(heldKey('f13'), 105);
    assert.equal(comboMapping('f13'), null);
    assert.equal(heldKey('caps-lock'), SPARE_KEY.key);
    assert.deepEqual(comboMapping('caps-lock'), { src: CAPS_LOCK, dst: F18 });
    assert.deepEqual(comboMapping('right-cmd'), { src: RIGHT_CMD, dst: F18 });
  });

  test('another feature can’t change, drop or hold its key while it holds it', () => {
    const combo = comboRulesPart(readComboSettings({}));
    const others: RulesPart[] = [
      { swallow: [{ id: 's', key: SPARE_KEY.key, mods: ['cmd'] }] },
      { remaps: [{ id: 'r', from: { key: SPARE_KEY.key }, to: { key: 1 } }] },
      { remaps: [{ id: 'c', hold: 105, mods: ['cmd'], ms: 250 }] },
    ];
    for (const other of others) {
      for (const order of [
        [
          ['combo-key', combo],
          ['other', other],
        ],
        [
          ['other', other],
          ['combo-key', combo],
        ],
      ] as [string, RulesPart][][]) {
        const merged = mergeRules(new Map(order));
        assert.equal(merged.ok, false, JSON.stringify(order));
        assert.match(
          merged.ok ? '' : merged.error,
          /already used by (combo-key|other)$/,
        );
      }
    }
    // Watching its key, or a key with its modifiers, is fine.
    const merged = mergeRules(
      new Map<string, RulesPart>([
        ['combo-key', combo],
        [
          'other',
          { keys: [{ id: 'k', key: 40, mods: ['ctrl', 'opt', 'cmd'] }] },
        ],
      ]),
    );
    assert.ok(merged.ok);
  });
});

describe('macOS’s key mappings', () => {
  const printed = `(
        {
        HIDKeyboardModifierMappingDst = 30064771300;
        HIDKeyboardModifierMappingSrc = 30064771129;
    },
        {
        HIDKeyboardModifierMappingDst = 30064771113;
        HIDKeyboardModifierMappingSrc = 30064771172;
    }
)
`;

  test('reads what hidutil prints, and none', () => {
    assert.deepEqual(readKeyMappings(printed), [
      { src: CAPS_LOCK, dst: 0x7_0000_00e4 },
      { src: 0x7_0000_0064, dst: 0x7_0000_0029 },
    ]);
    assert.deepEqual(readKeyMappings('(null)\n'), []);
    assert.deepEqual(readKeyMappings(''), []);
    assert.deepEqual(readKeyMappings('(\n)'), []);
  });

  test('refuses what it can’t read, so nothing is written over unseen', () => {
    for (const text of [
      'hidutil: unknown property',
      '{ HIDKeyboardModifierMappingSrc = 1; HIDKeyboardModifierMappingDst = 2; }',
      '( { HIDKeyboardModifierMappingSrc = 1; } )',
      '( { HIDKeyboardModifierMappingSrc = -1; HIDKeyboardModifierMappingDst = 2; } )',
      '( { { HIDKeyboardModifierMappingSrc = 1; HIDKeyboardModifierMappingDst = 2; } } )',
      `( ${'{ HIDKeyboardModifierMappingSrc = 1; HIDKeyboardModifierMappingDst = 2; }, '.repeat(257)} )`,
    ]) {
      assert.equal(readKeyMappings(text), null, text);
    }
  });

  test('the JSON hidutil is given', () => {
    const mapping = comboMapping('caps-lock');
    assert.ok(mapping);
    assert.equal(
      keyMappingJson([mapping]),
      '{"UserKeyMapping":[{"HIDKeyboardModifierMappingSrc":30064771129,"HIDKeyboardModifierMappingDst":30064771181}]}',
    );
    assert.equal(keyMappingJson([]), '{"UserKeyMapping":[]}');
  });

  test('its mapping is added beside the person’s, and taking it out puts theirs back', () => {
    const mapping = comboMapping('caps-lock');
    assert.ok(mapping);
    const theirs = readKeyMappings(printed);
    assert.ok(theirs);
    const on = withCombo(theirs, mapping);
    // Their Caps Lock mapping waits while Combo Key has the key.
    assert.deepEqual(on.mappings, [theirs[1], mapping]);
    assert.deepEqual(on.displaced, [theirs[0]]);
    const off = withoutCombo(on.mappings, mapping, on.displaced);
    assert.deepEqual(
      new Set(off.map((one) => JSON.stringify(one))),
      new Set(theirs.map((one) => JSON.stringify(one))),
    );
  });

  test('turning off leaves no mapping of its own, and doesn’t undo one made since', () => {
    const mapping = comboMapping('right-cmd');
    assert.ok(mapping);
    const on = withCombo([], mapping);
    assert.deepEqual(on.displaced, []);
    assert.deepEqual(withoutCombo(on.mappings, mapping, on.displaced), []);
    // Its own mapping already there (from a run that didn't stop) is taken
    // as its own, not as the person's.
    assert.deepEqual(withCombo([mapping], mapping).displaced, []);
    // The person mapped the key to something else since: that stays.
    const since = { src: RIGHT_CMD, dst: 0x7_0000_0029 };
    assert.deepEqual(withoutCombo([since], mapping, []), [since]);
    const displaced = [{ src: RIGHT_CMD, dst: 0x7_0000_00e3 }];
    assert.deepEqual(withoutCombo([since], mapping, displaced), [since]);
  });
});

describe('hotkeys shown with ✦', () => {
  test('⌃⌥⌘ show as ✦ while Combo Key runs', () => {
    const combo = { shift: false };
    assert.equal(formatAccelerator('Command+Control+Alt+K', combo), '✦K');
    assert.equal(
      formatAccelerator('Command+Control+Alt+Shift+K', combo),
      '⇧✦K',
    );
    assert.equal(formatAccelerator('Command+Control+Alt+Return', combo), '✦↩');
    // Not all three: as before.
    assert.equal(formatAccelerator('Control+Alt+K', combo), '⌃⌥K');
    assert.equal(formatAccelerator('Command+Control+Alt+K', null), '⌃⌥⌘K');
    assert.equal(formatAccelerator('Command+Control+Alt+K'), '⌃⌥⌘K');
  });

  test('with ⇧ part of it, only all four show as ✦', () => {
    const combo = { shift: true };
    assert.equal(formatAccelerator('Command+Control+Alt+Shift+K', combo), '✦K');
    assert.equal(formatAccelerator('Command+Control+Alt+K', combo), '⌃⌥⌘K');
  });
});
