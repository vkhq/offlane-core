// SPDX-License-Identifier: GPL-3.0-or-later
// Software Updates: what macOS has waiting to install. "software update"
// and "macos update" name it. Apple's servers are asked only once its row
// is run.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  SOFTWARE_UPDATE_ARGS,
  SOFTWARE_UPDATE_FILE,
} from '../../../shared/system/softwareUpdates';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const SOFTWARE_UPDATES = card({
  id: 'software-updates',
  title: 'Software Updates',
  phrases: [
    'software update',
    'software updates',
    'macos update',
    'macos updates',
    'update macos',
    'mac update',
    'update my mac',
    'system update',
    'any updates',
    'softwareupdate',
    'softwareupdate -l',
    'softwareupdate --list',
  ],
  program: { file: SOFTWARE_UPDATE_FILE, args: SOFTWARE_UPDATE_ARGS },
  screen: 'list',
});

/** Its one row, which opens the view once it is run. */
export const softwareUpdatesFeature = (
  open: () => RunResult,
): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(SOFTWARE_UPDATES.id, 'open'),
      source: 'phrase',
      title: 'Software Updates',
      subtitle: 'What macOS has waiting to install',
      command: commandOf(SOFTWARE_UPDATES),
      actions: ['run'],
    },
  ],
  run: () => open(),
});
