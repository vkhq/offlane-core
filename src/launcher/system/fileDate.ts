// SPDX-License-Identifier: GPL-3.0-or-later
// Change Its Date: "change date", "change date to 25 dec". A row for each
// file held in the launcher, and one to choose a file; nothing is read
// until one is run, and then a list offers now, and the day typed, each
// asked twice. The day is read by the launcher's own date reader.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import { lastPart } from '../../../shared/system/terminalHere';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { hashOf } from './whatsUsing';

export const FILE_DATE = card({
  id: 'file-date',
  title: 'Change Its Date',
  phrases: [
    'change date',
    'change its date',
    'change the date',
    'change file date',
    'change date of file',
    'change modified date',
    'change date modified',
    'set file date',
    'touch file',
    'change date to {date}',
    'change its date to {date}',
    'change the date to {date}',
    'change file date to {date}',
    'set date to {date}',
    'set file date to {date}',
  ],
  screen: 'list',
});

/** The most held files offered a row each. */
export const MAX_DATE_ROWS = 5;

const CHOOSE_ROW = phraseItemId(FILE_DATE.id, 'choose');
const heldRow = (path: string) =>
  phraseItemId(FILE_DATE.id, `held-${hashOf(path)}`);

export interface FileDateDeps {
  /** The files and folders held in the launcher, by path. */
  held: () => readonly string[];
  /** Asks for a file; null if none was chosen. */
  choose: () => Promise<string | null>;
  /** Opens the list for a file, with the day typed. */
  open: (path: string, day?: string) => RunResult;
}

export const fileDateFeature = (deps: FileDateDeps): PhraseFeature => ({
  rows: ({ blanks }) => {
    const subtitle =
      blanks.date === undefined ? 'To now' : `To ${blanks.date}, or to now`;
    return [
      ...deps
        .held()
        .slice(0, MAX_DATE_ROWS)
        .map(
          (path): LauncherItem => ({
            id: heldRow(path),
            source: 'phrase',
            title: `Change ${lastPart(path)}’s Date…`,
            subtitle,
            actions: ['run'],
          }),
        ),
      {
        id: CHOOSE_ROW,
        source: 'phrase',
        title: 'Change a File’s Date…',
        subtitle,
        enter: 'Choose a File',
        actions: ['run'],
      },
    ];
  },
  run: async (_run, { blanks }, row): Promise<RunResult> => {
    if (row.id === CHOOSE_ROW) {
      const path = await deps.choose();
      return path === null
        ? { kind: 'done', hide: false }
        : deps.open(path, blanks.date);
    }
    const path = deps.held().find((one) => heldRow(one) === row.id);
    if (path === undefined) throw new Error('That isn’t held any more');
    return deps.open(path, blanks.date);
  },
});
