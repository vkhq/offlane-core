// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Space: how much is free on the startup disk, read at once from the
// file system. ↵ opens Disk Tidy, which helps free more; ⌘K copies it.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { diskAnswer } from '../../../shared/system/answers';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const DISK_SPACE = card({
  id: 'disk-space',
  title: 'Disk Space',
  phrases: [
    'disk space',
    'free space',
    'free disk space',
    'storage',
    'storage space',
    'how much space',
    'how much space is left',
    'how much space do i have',
    'df',
    'df -h',
  ],
  program: { file: '/bin/df', args: ['-h'] },
  screen: 'list',
});

export interface DiskSpaceDeps {
  /** The startup disk's free and total bytes, read at once; null where it
   *  can't be. */
  read: () => { free: number; total: number } | null;
  openTidy: () => Promise<RunResult>;
  copy: (text: string) => RunResult;
}

export const diskSpaceFeature = (deps: DiskSpaceDeps): PhraseFeature => ({
  rows: () => {
    const space = deps.read();
    if (!space) return [];
    return [
      {
        id: phraseItemId(DISK_SPACE.id, 'free'),
        source: 'phrase',
        ...diskAnswer(space.free, space.total),
        command: commandOf(DISK_SPACE),
        actions: ['run', 'copy-result'],
      },
    ];
  },
  run: (run, _match, row) =>
    run.action === 'copy-result' ? deps.copy(row.title) : deps.openTidy(),
});
