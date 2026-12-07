// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  appsToQuit,
  awakeLine,
  hasShortcut,
  openApps,
  readsOn,
  wifiDevice,
  wifiIsOn,
} from '../../shared/launcher/systemState';

describe('what the Mac answers', () => {
  test('the Wi-Fi port’s device, wherever it is listed', () => {
    const ports = (name: string, device: string) =>
      `\nHardware Port: Thunderbolt Bridge\nDevice: bridge0\nEthernet Address: aa\n\nHardware Port: ${name}\nDevice: ${device}\nEthernet Address: bb\n\nVLAN Configurations\n===================\n`;
    assert.equal(wifiDevice(ports('Wi-Fi', 'en0')), 'en0');
    assert.equal(wifiDevice(ports('AirPort', 'en1')), 'en1');
    assert.equal(
      wifiDevice(ports('Wi-Fi', 'en0').replace(/\n/g, '\r\n')),
      'en0',
    );
    assert.equal(wifiDevice(ports('Ethernet', 'en0')), null);
    assert.equal(wifiDevice(''), null);
  });

  test('a device that isn’t one is never handed on', () => {
    for (const odd of ['-setairportpower', 'en0;reboot', '../x', 'EN0', 'en']) {
      assert.equal(
        wifiDevice(`Hardware Port: Wi-Fi\nDevice: ${odd}\n`),
        null,
        odd,
      );
    }
  });

  test('whether Wi-Fi is on, off, or neither', () => {
    assert.equal(wifiIsOn('Wi-Fi Power (en0): On\n'), true);
    assert.equal(wifiIsOn('Wi-Fi Power (en0): Off'), false);
    assert.equal(wifiIsOn('en5 is not a Wi-Fi interface.\n'), null);
    assert.equal(wifiIsOn(''), null);
  });

  test('a setting that is on, as `defaults` writes it', () => {
    for (const on of ['1', 'true\n', ' YES ']) assert.ok(readsOn(on), on);
    for (const off of ['0', 'false', '', 'no', '11']) {
      assert.ok(!readsOn(off), off);
    }
  });

  test('the apps open, and nothing that isn’t one', () => {
    const listed = [
      '300\tcom.apple.Safari\tSafari',
      '301\tcom.apple.Safari\tSafari',
      '\tcom.apple.Notes\tNotes',
      '0\tcom.apple.Notes\tNotes',
      '12x\tcom.apple.Notes\tNotes',
      '400\tnot a bundle id\tOdd',
      '500\tcom.example.nameless\t ',
      '600\tcom.example.long\t' + 'n'.repeat(300),
      'garbage',
      '',
    ].join('\n');
    const apps = openApps(listed);
    assert.deepEqual(
      apps.map(({ pid, bundleId }) => [pid, bundleId]),
      [
        [300, 'com.apple.Safari'],
        [600, 'com.example.long'],
      ],
    );
    assert.equal(apps[1].name.length, 100);
    assert.deepEqual(openApps(''), []);
  });

  test('a shortcut is there only by its whole name', () => {
    const list = 'Morning\nOfflane Do Not Disturb On \nOther\r\n';
    assert.ok(hasShortcut(list, 'Offlane Do Not Disturb On'));
    assert.ok(!hasShortcut(list, 'Offlane Do Not Disturb'));
    assert.ok(!hasShortcut('', 'Other'));
  });
});

describe('what is decided from it', () => {
  const open = [
    { pid: 1, bundleId: 'com.apple.finder', name: 'Finder' },
    { pid: 2, bundleId: 'app.offlane.desktop', name: 'Offlane' },
    { pid: 3, bundleId: 'com.apple.Safari', name: 'Safari' },
    { pid: 4, bundleId: 'com.apple.Notes', name: 'Notes' },
  ];
  const ids = (keep: string[]) =>
    appsToQuit(open, keep, 'app.offlane.desktop').map(
      ({ bundleId }) => bundleId,
    );

  test('Finder and Offlane itself are never quit', () => {
    assert.deepEqual(ids([]), ['com.apple.Safari', 'com.apple.Notes']);
  });

  test('nor the apps to keep, however their ids are cased', () => {
    assert.deepEqual(ids(['com.apple.safari']), ['com.apple.Notes']);
    assert.deepEqual(ids(['com.apple.Safari', 'com.apple.Notes']), []);
    // One kept that isn't open changes nothing.
    assert.deepEqual(ids(['com.example.closed']).length, 2);
  });

  test('the menu’s line while the Mac is kept awake', () => {
    assert.equal(awakeLine({ until: null, app: null }), 'Staying Awake');
    assert.equal(
      awakeLine({ until: '15:42', app: null }),
      'Staying Awake Until 15:42',
    );
    assert.equal(
      awakeLine({ until: null, app: 'Safari' }),
      'Staying Awake While Safari Runs',
    );
  });
});
