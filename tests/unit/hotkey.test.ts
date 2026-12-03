import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  acceleratorFromKey,
  DEFAULT_HOTKEY,
  FALLBACK_HOTKEY,
  formatAccelerator,
  isValidAccelerator,
  type KeyPress,
} from '../../shared/launcher/hotkey';

const press = (code: string, mods: Partial<KeyPress> = {}): KeyPress => ({
  code,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe('isValidAccelerator', () => {
  test('accepts modifiers in order, then one key', () => {
    for (const ok of [
      DEFAULT_HOTKEY,
      FALLBACK_HOTKEY,
      'Control+Alt+L',
      'Command+Shift+Space',
      'Command+Control+Alt+Shift+K',
      'Alt+1',
      'Control+F5',
      'F13',
      'Command+,',
      'Alt+Return',
    ]) {
      assert.ok(isValidAccelerator(ok), ok);
    }
  });

  test('refuses anything else', () => {
    for (const bad of [
      'Space', // no modifier
      'L',
      'Shift+L', // Shift alone: would take capital L from every app
      'Alt+Control+L', // out of order
      'Alt+Alt+L', // repeated
      'Hyper+L', // unknown modifier
      'CommandOrControl+L', // not in this grammar
      'Control+Alt', // no key
      'Control+Alt+LL',
      'Control+Alt+l', // lower case
      'Control+Alt+F25',
      'Control+Alt+Plus',
      '',
      'x'.repeat(100),
      42,
      null,
    ]) {
      assert.ok(!isValidAccelerator(bad), String(bad));
    }
  });
});

describe('acceleratorFromKey', () => {
  test('letters, digits and named keys, by code', () => {
    assert.equal(
      acceleratorFromKey(press('KeyL', { ctrlKey: true, altKey: true })),
      'Control+Alt+L',
    );
    assert.equal(
      acceleratorFromKey(press('Digit3', { metaKey: true, shiftKey: true })),
      'Command+Shift+3',
    );
    assert.equal(
      acceleratorFromKey(press('Space', { altKey: true })),
      'Alt+Space',
    );
    assert.equal(acceleratorFromKey(press('F13')), 'F13');
    assert.equal(
      acceleratorFromKey(press('Comma', { metaKey: true })),
      'Command+,',
    );
  });

  test('null while only modifiers are held, or for a combination refused', () => {
    assert.equal(acceleratorFromKey(press('AltLeft', { altKey: true })), null);
    assert.equal(acceleratorFromKey(press('KeyL')), null);
    assert.equal(acceleratorFromKey(press('KeyL', { shiftKey: true })), null);
    assert.equal(acceleratorFromKey(press('IntlYen', { altKey: true })), null);
  });
});

describe('formatAccelerator', () => {
  test('as macOS shows shortcuts', () => {
    assert.equal(formatAccelerator('Alt+Space'), '⌥Space');
    assert.equal(formatAccelerator('Control+Alt+L'), '⌃⌥L');
    assert.equal(formatAccelerator('Command+Control+Alt+Shift+K'), '⌃⌥⇧⌘K');
    assert.equal(formatAccelerator('Alt+Return'), '⌥↩');
  });
});
