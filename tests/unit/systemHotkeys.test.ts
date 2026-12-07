import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { parsePlist } from '../../shared/launcher/plist';
import {
  acceleratorFromSystem,
  systemHotkeys,
  systemUse,
} from '../../shared/launcher/systemHotkeys';
import { SystemHotkeys } from '../../src/launcher/features/systemHotkeys';

const fixture = (name: string) =>
  readFileSync(
    path.join(__dirname, 'fixtures', 'symbolichotkeys', `${name}.plist`),
    'utf8',
  );

/** Those read from a fixture, as "number keys". */
const read = (name: string) =>
  systemHotkeys(parsePlist(fixture(name)))?.map(
    ({ id, accelerator }) => `${id} ${accelerator}`,
  );

describe('reading a property list', () => {
  test('dictionaries, arrays, text, numbers and yes or no', () => {
    // Compared as JSON: a dictionary read has no prototype.
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
    assert.deepEqual(
      plain(
        parsePlist(`<?xml version="1.0"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "x">
        <plist version="1.0"><dict>
          <key>a &amp; b</key><string>Tom &lt;&#38;&#x3E; Jerry</string>
          <!-- a note -->
          <key>n</key><array><integer>-3</integer><real>1.5</real><true/><false/></array>
          <key>empty</key><dict/>
          <key>none</key><string></string>
          <key>when</key><date>2026-12-07T00:00:00Z</date>
        </dict></plist>`),
      ),
      {
        'a & b': 'Tom <&> Jerry',
        n: [-3, 1.5, true, false],
        empty: {},
        none: '',
        when: '2026-12-07T00:00:00Z',
      },
    );
    assert.deepEqual(plain(parsePlist(fixture('other'))), {
      location: '~/Pictures & Shots',
    });
  });

  test('what isn’t one gives nothing, and never throws', () => {
    for (const bad of [
      undefined,
      42,
      '',
      'bplist00\u0000\u0001',
      '<plist version="1.0"><dict><key>a</key></dict></plist>',
      '<plist version="1.0"><dict><string>a</string></dict></plist>',
      '<plist version="1.0"><array><integer>x</integer></array></plist>',
      '<plist version="1.0"><array><integer></integer></array></plist>',
      '<plist version="1.0"><array><dict></array></dict></plist>',
      '<plist version="1.0"><string>a<b/></string></plist>',
      '<plist version="1.0"><dict/>',
      '<plist version="1.0"><script>x</script></plist>',
      fixture('cut-short'),
      `<plist version="1.0">${'<array>'.repeat(40)}${'</array>'.repeat(40)}</plist>`,
    ]) {
      assert.equal(parsePlist(bad), null, String(bad).slice(0, 60));
    }
  });

  test('a key named as part of an object is only a key', () => {
    const read = parsePlist(
      '<plist version="1.0"><dict><key>__proto__</key><dict><key>x</key><true/></dict></dict></plist>',
    ) as Record<string, unknown>;
    assert.deepEqual(Object.keys(read), ['__proto__']);
    assert.equal(({} as Record<string, unknown>).x, undefined);
  });
});

describe('the shortcuts macOS has for itself', () => {
  test('keys and modifiers as accelerators, by key code', () => {
    const command = 0x100000;
    const control = 0x40000;
    const option = 0x80000;
    const shift = 0x20000;
    const fn = 0x800000;
    assert.equal(acceleratorFromSystem(49, command), 'Command+Space');
    assert.equal(
      acceleratorFromSystem(20, command | control | shift),
      'Command+Control+Shift+3',
    );
    assert.equal(acceleratorFromSystem(2, command | option), 'Command+Alt+D');
    // Arrows and function keys carry fn whatever was pressed.
    assert.equal(acceleratorFromSystem(126, control | fn), 'Control+Up');
    assert.equal(acceleratorFromSystem(103, fn), 'F11');
    // Held with fn, a key Offlane doesn't know, or Shift alone: none of
    // these could be a hotkey of Offlane's.
    assert.equal(acceleratorFromSystem(12, fn), null);
    assert.equal(acceleratorFromSystem(65535, 0), null);
    assert.equal(acceleratorFromSystem(53, command), null);
    assert.equal(acceleratorFromSystem(0, shift), null);
    assert.equal(acceleratorFromSystem(0, 0), null);
  });

  test('a Mac as it comes: those turned on, and a new Mac’s that aren’t listed', () => {
    assert.deepEqual(read('stock'), [
      '7 Control+F2',
      '8 Control+F3',
      '9 Control+F4',
      '10 Control+F5',
      '11 Control+F6',
      '12 Control+F1',
      '13 Control+F7',
      '27 Command+`',
      '28 Command+Shift+3',
      '29 Command+Control+Shift+3',
      '30 Command+Shift+4',
      '31 Command+Control+Shift+4',
      '32 Control+Up',
      '33 Control+Down',
      '36 F11',
      '52 Command+Alt+D',
      '57 Control+F8',
      '59 Command+F5',
      '60 Control+Space',
      '61 Control+Alt+Space',
      '64 Command+Space',
      '65 Command+Alt+Space',
      '79 Control+Left',
      '81 Control+Right',
      '98 Command+Shift+/',
      '162 Command+Alt+F5',
      '184 Command+Shift+5',
    ]);
  });

  test('one turned off is free, one turned on or moved is taken', () => {
    const changed = systemHotkeys(parsePlist(fixture('changed'))) ?? [];
    assert.equal(systemUse(changed, 'Command+Space'), null);
    assert.equal(systemUse(changed, 'Command+Alt+Space'), null);
    assert.equal(systemUse(changed, 'Control+Space'), null);
    assert.equal(systemUse(changed, 'Control+1')?.name, 'Switch to Desktop 1');
    // Moved: its new keys are taken, a new Mac's keys for it are free.
    assert.equal(systemUse(changed, 'Command+Shift+3'), null);
    assert.equal(
      systemUse(changed, 'Command+Control+Alt+S')?.name,
      'Save Picture of Screen as a File',
    );
    // One with no name here is still taken.
    assert.deepEqual(systemUse(changed, 'Control+Alt+G'), {
      id: 999,
      accelerator: 'Control+Alt+G',
      name: 'A macOS Shortcut',
    });
    // Not listed, so as a new Mac has it.
    assert.equal(
      systemUse(changed, 'Command+Shift+4')?.name,
      'Save Picture of Selected Area as a File',
    );
  });

  test('entries that aren’t what they should be are left out, the rest kept', () => {
    const kept = read('misshapen') ?? [];
    assert.ok(kept.includes('64 Command+Space'));
    // One that isn't an entry at all says nothing, so it is as a new
    // Mac has it.
    assert.ok(kept.includes('33 Control+Down'));
    for (const id of [30, 31, 32, 36]) {
      assert.equal(
        kept.some((one) => one.startsWith(`${id} `)),
        false,
        String(id),
      );
    }
  });

  test('settings that aren’t these say nothing is known', () => {
    assert.equal(systemHotkeys(parsePlist(fixture('cut-short'))), null);
    assert.equal(systemHotkeys(parsePlist(fixture('other'))), null);
    assert.equal(systemHotkeys(null), null);
    assert.equal(systemHotkeys({ AppleSymbolicHotKeys: [] }), null);
  });

  test('a Mac with no settings yet has a new Mac’s', () => {
    const fresh = systemHotkeys({ AppleSymbolicHotKeys: {} }) ?? [];
    assert.equal(
      systemUse(fresh, 'Command+Space')?.name,
      'Show Spotlight Search',
    );
    assert.equal(systemUse(fresh, 'Control+Alt+C'), null);
  });
});

describe('reading them when asked', () => {
  test('read again each time, and one read is shared', async () => {
    let reads = 0;
    let xml: string | null = fixture('stock');
    const system = new SystemHotkeys(async () => {
      reads += 1;
      return xml;
    });
    assert.equal(system.list(), null);
    await Promise.all([system.refresh(), system.refresh()]);
    assert.equal(reads, 1);
    assert.ok(systemUse(system.list() ?? [], 'Command+Space'));
    xml = fixture('changed');
    await system.refresh();
    assert.equal(systemUse(system.list() ?? [], 'Command+Space'), null);
    // No file: a new Mac's.
    xml = null;
    await system.refresh();
    assert.ok(systemUse(system.list() ?? [], 'Command+Space'));
  });

  test('what can’t be read isn’t known, and nothing fails', async () => {
    let fail = false;
    const system = new SystemHotkeys(async () => {
      if (fail) throw new Error('no plutil');
      return fixture('stock');
    });
    await system.refresh();
    assert.ok(system.list());
    fail = true;
    await system.refresh();
    assert.equal(system.list(), null);
    const none = new SystemHotkeys();
    await none.refresh();
    assert.equal(none.list(), null);
  });
});
