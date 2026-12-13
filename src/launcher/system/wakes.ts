// SPDX-License-Identifier: GPL-3.0-or-later
// Why Did My Mac Wake: each time the Mac woke in the last day, and why. Its
// row reads nothing; once it is run, a list opens saying it is reading,
// since macOS's power log takes a few seconds, and the wakes follow by day.
// ↵ copies one.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  readWakes,
  WAKES_SINCE_MS,
  wakeRows,
} from '../../../shared/system/wakes';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';
import type { ListRead, ReadList } from './readList';

export const WAKES = card({
  id: 'why-wake',
  title: 'Why Did My Mac Wake?',
  phrases: [
    'why did my mac wake',
    'why did my mac wake up',
    'why did my mac wake up last night',
    'why does my mac wake',
    'why does my mac wake up',
    'why does my mac keep waking up',
    'why did it wake',
    'what woke my mac',
    'what woke my mac up',
    'wake reasons',
    'wake reason',
    'wake log',
    'pmset -g log',
  ],
  program: { file: '/usr/bin/pmset', args: ['-g', 'log'] },
  screen: 'list',
});

export interface WakesDeps {
  /** macOS's power log, as `pmset -g log` prints it. */
  readLog: () => Promise<string>;
  now: () => number;
  timeZone: () => string;
  locale: () => string;
  copy: (text: string) => RunResult;
  list: Pick<ReadList, 'open'>;
}

export const wakesFeature = (deps: WakesDeps): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(WAKES.id, 'list'),
      source: 'phrase',
      title: 'Why Did My Mac Wake?',
      subtitle: 'Each time it woke in the last day, and why',
      command: commandOf(WAKES),
      actions: ['run'],
    },
  ],
  run: () =>
    deps.list.open(
      {
        title: 'Why My Mac Woke',
        searchPlaceholder: 'Search Wakes…',
        label: 'Wake',
        reading: 'Reading the power log…',
        failed: 'The power log couldn’t be read',
      },
      async (): Promise<ListRead> => {
        const now = deps.now();
        const wakes = readWakes(await deps.readLog(), now - WAKES_SINCE_MS);
        return {
          sections: wakeRows(wakes, now, deps.timeZone(), deps.locale()).map(
            ({ day, rows }) => ({
              title: day,
              rows: rows.map((row) => ({
                ...row,
                offers: [
                  {
                    action: 'copy-result',
                    title: 'Copy',
                    run: () =>
                      deps.copy(`${day} ${row.title} (${row.subtitle})`),
                  },
                ],
              })),
            }),
          ),
          empty: 'Your Mac didn’t wake in the last day',
        };
      },
    ),
});
