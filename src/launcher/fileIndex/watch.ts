// SPDX-License-Identifier: GPL-3.0-or-later
// Watches a folder and every folder inside it, to keep the file index up
// to date without looking through it all again. On macOS, Node watches a
// whole tree through FSEvents. It says which path changed, not how: what
// did is found by looking at that path (./indexer.ts).
import { type FSWatcher, watch } from 'node:fs';
import path from 'node:path';

/**
 * Watches `folder` and all inside it. `changed` is called with each path
 * that changed, or with null when one did but the system couldn't say
 * which; `lost` when it stops hearing anything. What it answers with stops
 * watching.
 */
export type WatchTree = (
  folder: string,
  changed: (filePath: string | null) => void,
  lost: () => void,
) => () => void;

export const watchTree: WatchTree = (folder, changed, lost) => {
  let watcher: FSWatcher | null = null;
  try {
    // Watching never keeps the process from ending.
    watcher = watch(
      folder,
      { recursive: true, persistent: false },
      (_event, name) => changed(name ? path.join(folder, name) : null),
    );
    // The folder deleted, unmounted, or too much to watch: nothing more
    // will be heard of it, so whoever watches looks again later.
    watcher.on('error', () => {
      watcher?.close();
      watcher = null;
      lost();
    });
  } catch {
    // A folder that isn't there, or can't be read, has nothing to watch.
    lost();
  }
  return () => {
    watcher?.close();
    watcher = null;
  };
};
