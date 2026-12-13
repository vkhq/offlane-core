// SPDX-License-Identifier: GPL-3.0-or-later
// Hidden Switches: settings only Terminal reaches, such as the Dock's
// delay or how fast a held key repeats, as switches that say how they are
// and can be put back. "hidden switches", "dock delay" and "key repeat"
// name it; its phrases come from the fixed table in
// shared/system/switches.ts.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  DEFAULTS_FILE,
  switchCommand,
  switchOf,
  switchPhrases,
} from '../../../shared/system/switches';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const SWITCHES = card({
  id: 'switches',
  title: 'Hidden Switches',
  phrases: switchPhrases(),
  program: { file: DEFAULTS_FILE, args: ['read'] },
  screen: 'list',
});

const OPEN_ROW = phraseItemId(SWITCHES.id, 'open');

/** Its one row, which opens the list with the switch named first. Nothing
 *  is read until it is run, and nothing is changed from here: that is the
 *  list's, asked twice. */
export const switchesFeature = (
  open: (first?: string) => Promise<RunResult>,
): PhraseFeature => ({
  rows: (match) => {
    const named = switchOf(match.phrase);
    return [
      {
        id: OPEN_ROW,
        source: 'phrase',
        title: named ? `${named.title}…` : 'Hidden Switches…',
        subtitle: named?.what ?? 'Settings only Terminal reaches',
        ...(named && { command: switchCommand(named) }),
        actions: ['run'],
      },
    ];
  },
  run: (_run, match) => open(switchOf(match.phrase)?.id),
});
