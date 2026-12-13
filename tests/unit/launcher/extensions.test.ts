// SPDX-License-Identifier: GPL-3.0-or-later
// Extensions: what `systemextensionsctl list` prints is read into rows by
// kind, each with the app it came with; nothing is changed, and each row
// opens Login Items & Extensions. Nothing is run: the text is a recorded
// one, with made-up names.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import {
  appOf,
  EXTENSIONS_SETTING,
  kindTitle,
  readExtensions,
  stateText,
} from '../../../shared/system/extensions';
import { CARDS } from '../../../src/launcher/system/cards';
import { extensionSections } from '../../../src/launcher/system/extensions';

const LISTED = [
  '3 extension(s)',
  '--- com.apple.system_extension.network_extension',
  'enabled\tactive\tteamID\tbundleID (version)\tname\t[state]',
  '*\t*\tABCDE12345\tcom.example.vpn.tunnel (2.4.1/2401)\tExample VPN\t[activated enabled]',
  '\t\tABCDE12345\tcom.example.vpn.filter (2.4.1/2401)\tExample Filter\t[activated waiting for user]',
  // As newer macOS writes it, with where to change them.
  "--- com.apple.system_extension.driver_extension (Go to 'System Settings > General > Login Items & Extensions > Driver Extensions' to modify these system extension(s))",
  'enabled\tactive\tteamID\tbundleID (version)\tname\t[state]',
  '*\t\tFGHIJ67890\tcom.other.driver (1.0/1)\tOther Driver\t[terminated waiting to uninstall on reboot]',
  '',
].join('\n');

describe('the list', () => {
  test('each extension, by kind, with its fields', () => {
    const found = readExtensions(LISTED);
    assert.equal(found.length, 3);
    assert.deepEqual(found[0], {
      kind: 'com.apple.system_extension.network_extension',
      enabled: true,
      active: true,
      team: 'ABCDE12345',
      bundleId: 'com.example.vpn.tunnel',
      version: '2.4.1/2401',
      name: 'Example VPN',
      state: 'activated enabled',
    });
    assert.equal(found[2].kind, 'com.apple.system_extension.driver_extension');
    assert.deepEqual(found.map(stateText), [
      'On',
      'Waiting for you to allow it',
      'Removed when the Mac restarts',
    ]);
    assert.deepEqual(readExtensions('0 extension(s)\n'), []);
  });

  test('kinds and apps by name', () => {
    assert.equal(
      kindTitle('com.apple.system_extension.network_extension'),
      'Network',
    );
    assert.equal(
      kindTitle('com.apple.system_extension.driver_extension'),
      'Drivers',
    );
    assert.equal(
      kindTitle('com.apple.system_extension.endpoint_security_extension'),
      'Security',
    );
    assert.equal(
      kindTitle('com.apple.system_extension.camera_extension'),
      'Camera',
    );
    const apps = [
      { name: 'Example', bundleId: 'com.example' },
      { name: 'Example VPN', bundleId: 'com.example.vpn' },
      { name: 'No ID', bundleId: '' },
    ];
    assert.equal(appOf('com.example.vpn.tunnel', apps)?.name, 'Example VPN');
    assert.equal(appOf('com.examples.thing', apps), null);
  });

  test('rows by kind, each opening its setting, changing nothing', async () => {
    const opened: string[] = [];
    const copied: string[] = [];
    const sections = extensionSections(
      readExtensions(LISTED),
      [{ name: 'Example VPN', bundleId: 'com.example.vpn' }],
      {
        openSetting: async (url) => {
          opened.push(url);
          return { kind: 'done', hide: true };
        },
        copy: (text) => {
          copied.push(text);
          return { kind: 'done', hide: true };
        },
      },
    );
    assert.deepEqual(
      sections.map(({ title, rows }) => [title, rows.map((row) => row.title)]),
      [
        ['Network', ['Example VPN', 'Example Filter']],
        ['Drivers', ['Other Driver']],
      ],
    );
    assert.equal(sections[0].rows[0].subtitle, 'From Example VPN · On · 2.4.1');
    assert.equal(
      sections[1].rows[0].subtitle,
      'com.other.driver · Removed when the Mac restarts · 1.0',
    );
    const offers = sections[0].rows[0].offers;
    assert.deepEqual(
      offers.map(({ action }) => action),
      ['open', 'copy-result'],
    );
    assert.ok(offers.every((offer) => offer.asks === undefined));
    await offers[0].run('panel');
    await offers[1].run('panel');
    assert.deepEqual(opened, [EXTENSIONS_SETTING]);
    assert.deepEqual(copied, ['com.example.vpn.tunnel']);
  });

  test('the phrases', () => {
    for (const text of [
      'system extensions',
      'Kernel Extensions',
      'extensions',
    ]) {
      assert.equal(readPhrase(CARDS, text)?.card, 'extensions', text);
    }
  });
});
