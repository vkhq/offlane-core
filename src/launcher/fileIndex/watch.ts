// SPDX-License-Identifier: GPL-3.0-or-later
// Watches a folder and every folder inside it, to keep the file index up
// to date without looking through it all again. Either says which path
// changed, not how: what did is found by looking at that path
// (./indexer.ts).
//
// On a Mac the index's process hears of changes from FSEvents itself
// (src/native/file_index.mm), each with its number, so that the next start
// carries on from the last change written and hears of all that changed
// while it was stopped: then nothing needs looking through as it starts.
// Where that part isn't there, Node's own watch is used, which hears only
// what changes while it runs.
import { type FSWatcher, watch } from 'node:fs';
import path from 'node:path';

import { isEventId } from '../../../shared/launcher/fileEvents';
import type { FileIndexNative } from '../../native/fileIndex';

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

/** One change macOS told of: the path, its flags (as
 *  shared/launcher/fileEvents.ts reads them), and its number. */
export interface FileEvent {
  path: string;
  flags: number;
  id: number;
}

/** The changes macOS numbers, which can be heard again from a number. */
export interface FileEvents {
  /** The number of the latest change on this Mac; null where it can't be
   *  told. */
  latestId(): number | null;
  /** The identity of the volume a folder is on; null where it can't be
   *  told. */
  volume(folder: string): string | null;
  /**
   * Hears of each change in `folders` after `since` (null: from now): the
   * changes made while nothing listened first, then each as it comes.
   * `lost` when it couldn't start. What it answers with stops it, and
   * nothing more is heard after.
   */
  watch(
    folders: readonly string[],
    since: number | null,
    heard: (events: FileEvent[]) => void,
    lost: () => void,
  ): () => void;
}

/** How long macOS gathers changes before it tells them. */
export const EVENTS_LATENCY_MS = 500;

/** The changes as the native part hears them. Each is checked: one with no
 *  absolute path, or no number, is left out. */
export function nativeEvents(
  native: Pick<
    FileIndexNative,
    'latestEventId' | 'volumeId' | 'watchEvents' | 'unwatchEvents'
  >,
): FileEvents {
  return {
    latestId: () => {
      try {
        const id = native.latestEventId();
        return isEventId(id) ? id : null;
      } catch {
        return null;
      }
    },
    volume: (folder) => {
      try {
        const id = native.volumeId(folder);
        return typeof id === 'string' && id.length > 0 ? id : null;
      } catch {
        return null;
      }
    },
    watch: (folders, since, heard, lost) => {
      let on = true;
      let handle: number | null = null;
      try {
        handle = native.watchEvents(
          [...folders],
          since,
          EVENTS_LATENCY_MS,
          (events) => {
            if (!on || !Array.isArray(events)) return;
            const clean: FileEvent[] = [];
            for (const one of events) {
              if (!Array.isArray(one)) continue;
              const [filePath, flags, id] = one;
              if (typeof filePath !== 'string' || !filePath.startsWith('/')) {
                continue;
              }
              if (!Number.isInteger(flags) || !isEventId(id)) continue;
              clean.push({ path: filePath, flags, id });
            }
            if (clean.length === 0) return;
            try {
              heard(clean);
            } catch (error) {
              console.error('[file index] A change couldn’t be taken:', error);
            }
          },
        );
      } catch (error) {
        console.warn('[file index] Changes couldn’t be heard:', error);
        handle = null;
      }
      if (handle === null) {
        on = false;
        lost();
      }
      return () => {
        if (!on) return;
        on = false;
        if (handle !== null) {
          try {
            native.unwatchEvents(handle);
          } catch {
            // Already stopped.
          }
        }
      };
    },
  };
}
