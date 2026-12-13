// SPDX-License-Identifier: GPL-3.0-or-later
// Back Up Now: Time Machine's progress, with Start and Stop. "time
// machine", "back up now" and "tmutil status" name it.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  TM_STATUS_ARGS,
  TMUTIL_FILE,
} from '../../../shared/system/timeMachine';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const BACK_UP_NOW = card({
  id: 'back-up-now',
  title: 'Back Up Now',
  phrases: [
    'time machine',
    'time machine status',
    'back up now',
    'backup now',
    'back up my mac',
    'backup my mac',
    'start backup',
    'start a backup',
    'stop backup',
    'stop the backup',
    'backup status',
    'is my mac backed up',
    'tmutil',
    'tmutil status',
    'tmutil startbackup',
  ],
  program: { file: TMUTIL_FILE, args: TM_STATUS_ARGS },
  screen: 'list',
});

/** Its one row, which reads and opens the list once it is run. */
export const backUpNowFeature = (
  open: () => Promise<RunResult>,
): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(BACK_UP_NOW.id, 'open'),
      source: 'phrase',
      title: 'Back Up Now',
      subtitle: 'Time Machine’s progress, with Start and Stop',
      command: commandOf(BACK_UP_NOW),
      actions: ['run'],
    },
  ],
  run: () => open(),
});
