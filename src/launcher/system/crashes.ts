// SPDX-License-Identifier: GPL-3.0-or-later
// What Crashed: the apps that crashed, stopped answering or used too much
// in the last month, from the names of the reports macOS wrote for them,
// newest first. Its row reads nothing; once it is run, the folder's names
// are listed. ↵ opens a report, ⌘K shows it in Finder.
import { wallTime } from '../../../shared/launcher/clock';
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { crashRows, readReports } from '../../../shared/system/crashes';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import type { ListRead, ReadList } from './readList';

export const CRASHES = card({
  id: 'crashed',
  title: 'What Crashed',
  phrases: [
    'what crashed',
    'what crashed?',
    'what crashed on my mac',
    'what has crashed',
    'crash',
    'crashes',
    'crashed',
    'recent crashes',
    'crash report',
    'crash reports',
    'crash log',
    'crash logs',
    'app crashed',
    'why did it crash',
    'why did my app crash',
  ],
  screen: 'list',
});

export interface CrashesDeps {
  /** The names of the files in the reports folder. */
  files: () => Promise<string[]>;
  /** A report's full path, by its name. */
  pathOf: (file: string) => string;
  open: (path: string) => Promise<RunResult>;
  reveal: (path: string) => RunResult;
  now: () => number;
  timeZone: () => string;
  locale: () => string;
  list: Pick<ReadList, 'open'>;
}

export const crashesFeature = (deps: CrashesDeps): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(CRASHES.id, 'list'),
      source: 'phrase',
      title: 'What Crashed',
      subtitle: 'Apps that crashed or stopped answering this month',
      actions: ['run'],
    },
  ],
  run: () =>
    deps.list.open(
      {
        title: 'What Crashed',
        searchPlaceholder: 'Search Reports…',
        label: 'Crash',
        reading: 'Reading crash reports…',
        failed: 'Crash reports couldn’t be read',
      },
      async (): Promise<ListRead> => {
        const today = wallTime(deps.now(), deps.timeZone());
        const reports = readReports(await deps.files(), today);
        const said = crashRows(reports, today, deps.locale());
        return {
          sections: [
            {
              rows: reports.map((report, at) => {
                const path = deps.pathOf(report.file);
                return {
                  ...said[at],
                  offers: [
                    {
                      action: 'open',
                      title: 'Open Report',
                      run: () => deps.open(path),
                    },
                    {
                      action: 'reveal',
                      title: 'Show in Finder',
                      run: () => deps.reveal(path),
                    },
                  ],
                };
              }),
            },
          ],
          empty: 'Nothing crashed in the last month',
        };
      },
    ),
});
