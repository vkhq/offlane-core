// SPDX-License-Identifier: GPL-3.0-or-later
// Watches the folder screenshots are saved in, to hear of a new one, or of
// one deleted, without looking at the whole disk on a timer. On macOS,
// Node watches a folder through FSEvents. It only says that something in
// the folder changed, and by what name where that is known: what did is
// found by looking (./indexer.ts).
import { type FSWatcher, watch } from 'node:fs';

/** Watches `folder`, calling `changed` whenever something in it does,
 *  with its name where the system gives one; what it answers with stops
 *  that. */
export type WatchFolder = (
  folder: string,
  changed: (name?: string) => void,
) => () => void;

export const watchFolder: WatchFolder = (folder, changed) => {
  let watcher: FSWatcher | null = null;
  try {
    // Watching never keeps the process from ending.
    watcher = watch(folder, { persistent: false }, (_event, name) =>
      changed(name ?? undefined),
    );
    // A folder deleted or unmounted while watched: there is nothing more
    // to hear from it, and the next look at the disk watches afresh.
    watcher.on('error', () => {
      watcher?.close();
      watcher = null;
    });
  } catch {
    // A folder that isn't there, or can't be read, has nothing to watch.
  }
  return () => {
    watcher?.close();
    watcher = null;
  };
};
