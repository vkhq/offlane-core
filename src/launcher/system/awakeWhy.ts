// SPDX-License-Identifier: GPL-3.0-or-later
// What's Keeping My Mac Awake: each app or process that holds the Mac
// awake, as macOS's power settings list them.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const AWAKE_WHY = card({
  id: 'awake-why',
  title: 'What’s Keeping My Mac Awake',
  phrases: [
    "why won't my mac sleep",
    "why won't the mac sleep",
    "why doesn't my mac sleep",
    'who is keeping my mac awake',
    "who's keeping my mac awake",
    'what is keeping my mac awake',
    "what's keeping my mac awake",
    'pmset -g assertions',
  ],
  program: { file: '/usr/bin/pmset', args: ['-g', 'assertions'] },
  screen: 'list',
});

/** Its one row, which reads what holds the Mac awake once it is run. */
export const awakeWhyFeature = (
  open: () => Promise<RunResult>,
): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(AWAKE_WHY.id, 'open'),
      source: 'phrase',
      title: 'What’s Keeping My Mac Awake',
      subtitle: 'Each app holding it awake, and for how long',
      command: commandOf(AWAKE_WHY),
      actions: ['run'],
    },
  ],
  run: () => open(),
});
