// SPDX-License-Identifier: GPL-3.0-or-later
// Devices Nearby: the devices on this Mac's network that it has lately
// spoken to, by name and address. Its row reads nothing; once it is run, a
// list opens saying it is looking, and the Mac's address table follows. ↵
// copies an address; ⌘K opens it in the browser, as a router or a printer
// has a page of its own, which contacts that device only then.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { deviceTitle, type NearbyDevice } from '../../../shared/system/nearby';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';
import type { ListRead, ReadList } from './readList';

export const NEARBY = card({
  id: 'nearby',
  title: 'Devices Nearby',
  phrases: [
    'devices nearby',
    'nearby devices',
    'devices on my network',
    'devices on my wifi',
    'devices on my wi-fi',
    'who is on my wifi',
    'who is on my wi-fi',
    "who's on my wifi",
    "who's on my wi-fi",
    'who is on my network',
    "who's on my network",
    'what is on my network',
    "what's on my network",
    'network devices',
    'arp',
    'arp -a',
  ],
  program: { file: '/usr/sbin/arp', args: ['-a'] },
  screen: 'list',
});

export interface NearbyDeps {
  /** The devices in the Mac's address table. */
  read: () => Promise<NearbyDevice[]>;
  copy: (text: string) => RunResult;
  open: (url: string) => Promise<RunResult>;
  list: Pick<ReadList, 'open'>;
}

export const nearbyFeature = (deps: NearbyDeps): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(NEARBY.id, 'list'),
      source: 'phrase',
      title: 'Devices Nearby',
      subtitle: 'Devices on your network your Mac has spoken to lately',
      command: commandOf(NEARBY),
      actions: ['run'],
    },
  ],
  run: () =>
    deps.list.open(
      {
        title: 'Devices Nearby',
        searchPlaceholder: 'Search Devices…',
        label: 'Device',
        reading: 'Looking at your network…',
        failed: 'Your network couldn’t be looked at',
      },
      async (): Promise<ListRead> => {
        const devices = await deps.read();
        return {
          sections: [
            {
              rows: devices.map((device) => ({
                title: deviceTitle(device),
                subtitle: `${device.address} · ${device.via}`,
                offers: [
                  {
                    action: 'copy-address',
                    title: 'Copy Address',
                    run: () => deps.copy(device.address),
                  },
                  {
                    action: 'open',
                    title: 'Open in Browser',
                    run: () => deps.open(`http://${device.address}/`),
                  },
                ],
              })),
            },
          ],
          empty: 'No other device has been seen on your network lately',
        };
      },
    ),
});
