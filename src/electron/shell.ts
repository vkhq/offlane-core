// SPDX-License-Identifier: GPL-3.0-or-later
// The Finder's part: the Trash, and showing a file (see types.ts).
import { execFile } from 'node:child_process';

import { shell } from 'electron';

import type { CoreShell } from './types';

export const coreShell: CoreShell = {
  trashItem: (file) => shell.trashItem(file),
};

/**
 * Shows something in Finder, with Finder in front. The launcher never makes
 * Offlane the active app, and from there shell.showItemInFolder selects it
 * in a Finder that stays behind; `open -R` brings Finder forward. Every
 * path main holds is absolute, so none can be read as an option.
 */
export function reveal(...targets: string[]): Promise<void> {
  return new Promise((resolve) =>
    execFile(
      '/usr/bin/open',
      ['-R', ...targets],
      { timeout: 5000 },
      (error) => {
        if (error && targets[0]) shell.showItemInFolder(targets[0]);
        resolve();
      },
    ),
  );
}
