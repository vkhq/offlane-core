// SPDX-License-Identifier: GPL-3.0-or-later
// Deletes the file index, every file of it, of every layout. Its own process
// does this when the person asks for the index to go (./indexer.ts); the
// core does it only once that process has ended without doing so, so that
// there is never more than one owner of the files at a time. It deletes
// nothing but the index's own files, found by their names alone. No
// Electron import, so unit tests load it.
import { rm } from 'node:fs/promises';
import path from 'node:path';

import { indexFiles } from './layout';

/** Deletes every file of the index in `dir`, of every layout, newer ones
 *  too: the person asked for it all to go. Each must be closed first. */
export async function eraseIndex(dir: string): Promise<void> {
  for (const { name } of await indexFiles(dir)) {
    await rm(path.join(dir, name), { force: true });
  }
}
