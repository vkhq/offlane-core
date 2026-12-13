// SPDX-License-Identifier: GPL-3.0-or-later
// Devices Nearby: the devices in the Mac's address table, each once, by
// address, without this Mac's own, broadcast or multicast addresses, or
// ones that never answered. The table is a fixed text, as `arp -a` prints
// it; nothing is run.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import { deviceTitle, readNearby } from '../../../shared/system/nearby';
import { CARDS } from '../../../src/launcher/system/cards';
import { nearbyFeature } from '../../../src/launcher/system/nearby';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { ReadList } from '../../../src/launcher/system/readList';
import { Views } from '../../../src/launcher/views';

const ARP = `router.lan (192.168.1.1) at a4:2b:b0:12:34:56 on en0 ifscope [ethernet]
? (192.168.1.40) at (incomplete) on en0 ifscope [ethernet]
office-printer.local. (192.168.1.12) at 0:1b:a9:aa:bb:cc on en0 ifscope [ethernet]
? (192.168.1.9) at 3c:22:fb:0:11:22 on en0 ifscope [ethernet]
my-mac.lan (192.168.1.21) at 3c:22:fb:aa:aa:aa on en0 ifscope permanent [ethernet]
? (192.168.1.255) at ff:ff:ff:ff:ff:ff on en0 ifscope [ethernet]
? (224.0.0.251) at 1:0:5e:0:0:fb on en0 ifscope permanent [ethernet]
? (239.255.255.250) at 1:0:5e:7f:ff:fa on en0 ifscope permanent [ethernet]
? (169.254.10.2) at 3c:22:fb:0:11:23 on en0 [ethernet]
router.lan (192.168.1.1) at a4:2b:b0:12:34:56 on en1 ifscope [ethernet]
`;

describe('the address table', () => {
  test('each device once, in address order', () => {
    const devices = readNearby(ARP, ['192.168.1.21']);
    assert.deepEqual(devices, [
      { name: 'router.lan', address: '192.168.1.1', via: 'en0' },
      { name: null, address: '192.168.1.9', via: 'en0' },
      { name: 'office-printer.local', address: '192.168.1.12', via: 'en0' },
    ]);
    assert.deepEqual(devices.map(deviceTitle), [
      'router',
      'Unknown Device',
      'office-printer',
    ]);
    assert.deepEqual(readNearby('', []), []);
  });
});

describe('the row', () => {
  test('nothing is read until it is run', async () => {
    const patches: ViewPatch[] = [];
    const list = new ReadList({
      views: new Views((patch) => patches.push(patch)),
      byHand: 'No',
    });
    let read = 0;
    const copied: string[] = [];
    const feature = nearbyFeature({
      read: async () => {
        read += 1;
        return readNearby(ARP, []);
      },
      copy: (text) => {
        copied.push(text);
        return { kind: 'done', hide: true };
      },
      open: async () => ({ kind: 'done', hide: true }),
      list,
    });
    const match = readPhrase(CARDS, "who's on my wifi");
    assert.equal(match?.card, 'nearby');
    const [row] = feature.rows(match);
    assert.equal(read, 0);
    await feature.run({ action: 'run' } as PhraseRun, match, row);
    await list.settled();
    assert.equal(read, 1);
    const patch = patches[0];
    assert.ok(patch.op === 'set-items');
    const [router] = patch.payload[0].items;
    assert.equal(router.subtitle, '192.168.1.1 · en0');
    await list.run(
      { itemId: router.id, action: 'copy-address' } as ProcessRun,
      'panel',
    );
    assert.deepEqual(copied, ['192.168.1.1']);
  });
});
