// SPDX-License-Identifier: GPL-3.0-or-later
// Apps Using the Network: each app's traffic, live, from macOS's `nettop`,
// read only while its view is open.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { NETTOP_ARGS, NETTOP_FILE } from '../../../shared/system/networkUse';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const NETWORK_USE = card({
  id: 'network-use',
  title: 'Apps Using the Network',
  phrases: [
    'network usage',
    'network use',
    'network activity',
    'nettop',
    'who is using wifi',
    "who's using wifi",
    'who is using the wifi',
    "who's using the wifi",
    'who is using the network',
    "who's using the network",
    'what is using the network',
    "what's using the network",
    'what is using my internet',
    "what's using my internet",
    'apps using the network',
  ],
  program: { file: NETTOP_FILE, args: NETTOP_ARGS },
  screen: 'list',
});

/** Its one row, which opens the live list once it is run. */
export const networkUseFeature = (open: () => RunResult): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(NETWORK_USE.id, 'open'),
      source: 'phrase',
      title: 'Apps Using the Network',
      subtitle: 'What each app moves, live',
      command: commandOf(NETWORK_USE),
      actions: ['run'],
    },
  ],
  run: () => open(),
});
