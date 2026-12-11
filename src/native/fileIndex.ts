// SPDX-License-Identifier: GPL-3.0-or-later
// The file index's native part (file_index.mm beside this), as the index's
// own process loads it. Only that process imports this file: the core never
// loads it (a test checks), so nothing it does can slow the core.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/** One thing in a folder: its name, whether it is a folder (a link never
 *  is), and when it last changed (ms), or null where macOS didn't say. */
export type NativeEntry = [name: string, folder: boolean, mtime: number | null];

/** One change: the path, macOS's flags for it, and its number. */
export type NativeEvent = [path: string, flags: number, id: number];

/** What file_index.node exports. */
export interface FileIndexNative {
  /** A folder read in bulk, each name once; 'failed' when the bulk read
   *  itself failed, and the folder is to be read the slower way. */
  readFolder(
    folder: string,
  ): Promise<NativeEntry[] | 'gone' | 'unreadable' | 'failed'>;
  /** The number of the latest change on this Mac. */
  latestEventId(): number;
  /** The identity of the volume a folder is on; null where it can't be
   *  told. */
  volumeId(folder: string): string | null;
  /** Hears of each change in these folders, after `since` (null: from
   *  now), in groups at most `latencyMs` apart. A number to stop it by, or
   *  null if it couldn't start. */
  watchEvents(
    folders: string[],
    since: number | null,
    latencyMs: number,
    heard: (events: NativeEvent[]) => void,
  ): number | null;
  unwatchEvents(handle: number): void;
  /** Puts the process's disk use behind every other program's; whether
   *  macOS took it. */
  throttleDisk(): boolean;
  /** Keeps a file out of Time Machine; whether macOS took it. */
  excludeFromBackup(file: string): boolean;
}

/** The file's name, in `native/` beside the built core, or beside this file
 *  while it runs from source. */
export const FILE_INDEX_NATIVE_FILE = 'file_index.node';

/** Where the native part is: the release puts it in `native/` beside the
 *  built core; scripts/build-file-index.sh, beside this source file. */
export function fileIndexNativePath(
  from: string = __dirname,
  exists: (file: string) => boolean = existsSync,
): string {
  const built = path.join(from, 'native', FILE_INDEX_NATIVE_FILE);
  return exists(built) ? built : path.join(from, FILE_INDEX_NATIVE_FILE);
}

let native: FileIndexNative | null | undefined;

/** The file index's native part; null if it doesn't load, and then folders
 *  are read and watched as Node does. */
export function fileIndexNative(
  file: string = fileIndexNativePath(),
): FileIndexNative | null {
  if (process.platform !== 'darwin') return null;
  if (native === undefined) {
    try {
      // Required here, not imported, so it loads only on macOS, and by a
      // path the bundler leaves alone.
      native = createRequire(__filename)(file) as FileIndexNative;
    } catch (error) {
      console.warn('[file index] Its native part didn’t load:', error);
      native = null;
    }
  }
  return native;
}
