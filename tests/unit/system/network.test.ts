// SPDX-License-Identifier: GPL-3.0-or-later
// The network gauge's menu: what macOS's `networkQuality` and `nettop`
// print, read from fixtures, and the Mac's own addresses.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  addressText,
  bitRate,
  localAddresses,
  readConnectionTest,
  readNettop,
  testLine,
} from '../../../shared/system/network';

describe('Test Connection', () => {
  test('the speeds are read from what networkQuality prints', () => {
    const printed = JSON.stringify({
      base_rtt: 21.5,
      dl_flows: 12,
      dl_throughput: 245_123_456,
      ul_flows: 12,
      ul_throughput: 22_400_000,
      responsiveness: 1830,
      interface_name: 'en0',
    });
    const test = readConnectionTest(printed);
    assert.deepEqual(test, { down: 245_123_456, up: 22_400_000 });
    assert.ok(test);
    assert.equal(testLine(test), '245 Mbps down, 22 Mbps up');
  });

  test('a speed missing reads as nothing that way', () => {
    assert.deepEqual(readConnectionTest('{"dl_throughput": 5000000}'), {
      down: 5_000_000,
      up: 0,
    });
  });

  test('anything else is no result', () => {
    assert.equal(readConnectionTest(''), null);
    assert.equal(readConnectionTest('Error: no network'), null);
    assert.equal(readConnectionTest('[]'), null);
    assert.equal(readConnectionTest('{"dl_throughput": "fast"}'), null);
    assert.equal(readConnectionTest('{"dl_throughput": -1}'), null);
  });

  test('speeds are said as connections are sold', () => {
    assert.equal(bitRate(4_250_000), '4.3 Mbps');
    assert.equal(bitRate(87_600_000), '88 Mbps');
    assert.equal(bitRate(1_230_000_000), '1.2 Gbps');
  });
});

describe('the apps on the network', () => {
  const printed = [
    'time,,bytes_in,bytes_out,',
    '10:00:00.000000,launchd.1,9000,9000,',
    '10:00:00.000000,Safari.812,123456789,555,',
    'time,,bytes_in,bytes_out,',
    '10:00:01.000000,launchd.1,0,0,',
    '10:00:01.000000,Safari.812,1200000,3000,',
    '10:00:01.000000,com.apple.WebKit.Networking.900,40000,1000,',
    '10:00:01.000000,bad row,',
    '10:00:01.000000,nopid,5,5,',
    '',
  ].join('\n');

  test('without the time column too, as macOS 27 prints it', () => {
    const now = [
      ',bytes_in,bytes_out,',
      'Safari.812,9000000,7000,',
      ',bytes_in,bytes_out,',
      'Safari.812,1200000,3000,',
      'com.apple.WebKit.Networking.900,40000,1000,',
      'nopid,5,5,',
      '',
    ].join('\n');
    assert.deepEqual(readNettop(now), [
      { pid: 812, name: 'Safari', received: 1_200_000, sent: 3000 },
      {
        pid: 900,
        name: 'com.apple.WebKit.Networking',
        received: 40_000,
        sent: 1000,
      },
    ]);
  });

  test('the second block, what moved over the second, is read', () => {
    assert.deepEqual(readNettop(printed), [
      { pid: 1, name: 'launchd', received: 0, sent: 0 },
      { pid: 812, name: 'Safari', received: 1_200_000, sent: 3000 },
      {
        pid: 900,
        name: 'com.apple.WebKit.Networking',
        received: 40_000,
        sent: 1000,
      },
    ]);
  });

  test('the columns are found by their names', () => {
    const swapped = ['time,,bytes_out,bytes_in,', 't,Mail.5,10,20,'].join('\n');
    assert.deepEqual(readNettop(swapped), [
      { pid: 5, name: 'Mail', received: 20, sent: 10 },
    ]);
  });

  test('anything else reads as no apps', () => {
    assert.deepEqual(readNettop(''), []);
    assert.deepEqual(readNettop('nettop: not permitted'), []);
    assert.deepEqual(readNettop('time,,packets_in,\nt,A.1,5,'), []);
  });
});

describe('the Mac’s own addresses', () => {
  test('IPv4 on real interfaces, each once', () => {
    assert.deepEqual(
      localAddresses({
        lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
        en0: [
          { address: 'fe80::1', family: 'IPv6', internal: false },
          { address: '192.168.1.40', family: 'IPv4', internal: false },
        ],
        en5: [{ address: '10.0.0.7', family: 4, internal: false }],
        en6: [{ address: '169.254.10.2', family: 'IPv4', internal: false }],
        utun4: [{ address: '100.64.0.2', family: 'IPv4', internal: false }],
        bridge100: [
          { address: '192.168.2.1', family: 'IPv4', internal: false },
        ],
        en7: undefined,
      }),
      ['192.168.1.40', '10.0.0.7'],
    );
  });

  test('none connected is none', () => {
    assert.deepEqual(localAddresses({}), []);
  });
});

describe('the public address', () => {
  test('the echo’s answer is taken only if it could be an address', () => {
    assert.equal(addressText(' 81.2.69.160\n'), '81.2.69.160');
    assert.equal(addressText('2001:db8::7'), '2001:db8::7');
    assert.equal(addressText(''), null);
    assert.equal(addressText('<html>blocked</html>'), null);
    assert.equal(addressText('1'.repeat(60)), null);
  });
});
