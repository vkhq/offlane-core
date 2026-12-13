// SPDX-License-Identifier: GPL-3.0-or-later
// Biggest Folders: the folders in the home folder by size, one level at a
// time. "big folders", "folder sizes" and "du" name it.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { DU_FILE } from '../../../shared/system/bigFolders';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const BIG_FOLDERS = card({
  id: 'big-folders',
  title: 'Biggest Folders',
  phrases: [
    'big folders',
    'biggest folders',
    'largest folders',
    'large folders',
    'folder sizes',
    'folder size',
    'du',
    'du -sh',
    'du -sh *',
    'what is taking up space',
    "what's taking up space",
    'what is using my disk',
    "what's using my disk",
  ],
  program: { file: DU_FILE, args: ['-sh', '*'] },
  screen: 'list',
});

/** Its one row, which opens the home folder's list once it is run. */
export const bigFoldersFeature = (open: () => RunResult): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(BIG_FOLDERS.id, 'open'),
      source: 'phrase',
      title: 'Biggest Folders',
      subtitle: 'Your home folder’s folders by size',
      command: commandOf(BIG_FOLDERS),
      actions: ['run'],
    },
  ],
  run: () => open(),
});
