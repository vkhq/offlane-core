// SPDX-License-Identifier: GPL-3.0-or-later
// VPN: the VPNs set up on this Mac, connected and disconnected by hand.
// "vpn", "connect vpn" and "scutil --nc list" name it.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { SCUTIL_FILE, VPN_LIST_ARGS } from '../../../shared/system/vpn';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const VPN = card({
  id: 'vpn',
  title: 'VPN',
  phrases: [
    'vpn',
    'vpns',
    'my vpn',
    'vpn status',
    'connect vpn',
    'connect to vpn',
    'disconnect vpn',
    'turn on vpn',
    'turn off vpn',
    'vpn on',
    'vpn off',
    'scutil --nc list',
  ],
  program: { file: SCUTIL_FILE, args: VPN_LIST_ARGS },
  screen: 'list',
});

/** Its one row, which reads and opens the list once it is run. */
export const vpnFeature = (open: () => Promise<RunResult>): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(VPN.id, 'open'),
      source: 'phrase',
      title: 'VPN',
      subtitle: 'Connect or disconnect your VPNs',
      command: commandOf(VPN),
      actions: ['run'],
    },
  ],
  run: () => open(),
});
