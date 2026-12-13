// SPDX-License-Identifier: GPL-3.0-or-later
// Kill by Name: the apps and processes running with a name, to end. Never
// by a number or a pattern: "kill 3000" is a port, and a name is only
// words.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const KILL = card({
  id: 'kill',
  title: 'Kill by Name',
  phrases: [
    'kill {name}',
    'kill -9 {name}',
    'killall {name}',
    'killall -9 {name}',
    'pkill {name}',
    'pkill -9 {name}',
    'force quit {name}',
    'end process {name}',
  ],
  program: { file: '/usr/bin/pgrep', args: ['-l'] },
  screen: 'list',
});

/** Its one row, which lists what runs with the name once it is run: it
 *  never ends anything itself. */
export const killFeature = (
  open: (name: string) => Promise<RunResult>,
): PhraseFeature => ({
  rows: ({ blanks }) =>
    blanks.name === undefined
      ? []
      : [
          {
            id: phraseItemId(KILL.id, 'find'),
            source: 'phrase',
            title: `Find “${blanks.name}”`,
            subtitle: 'Apps and processes with that name, to end',
            command: `${commandOf(KILL)} ${blanks.name}`,
            actions: ['run'],
          },
        ],
  run: (_run, { blanks }) => {
    if (blanks.name === undefined) throw new Error('Say which name');
    return open(blanks.name);
  },
});
