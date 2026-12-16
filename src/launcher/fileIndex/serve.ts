// SPDX-License-Identifier: GPL-3.0-or-later
// The file index's own process, as it answers the core: it keeps the index
// (./indexer.ts), the one thing that walks the folders, watches them and
// writes the database, and is told what to do only through the messages in
// shared/launcher/fileIndexMessages.ts. The core reads the index on a
// connection of its own and hears how it is getting on only from here.
//
// One process keeps one index: the folder named by the first message is
// the only one it ever opens or deletes. It ends once it has stopped or
// deleted the index as asked, and on its way out it notes where a look is,
// so that the next process carries on from there.
//
// The entry (./process.ts) gives it the channel to the core; tests give a
// fake one, and fakes for the disk. No Electron import.
import { searchedFolder } from '../../../shared/folder/fileSearch';
import {
  checkToIndexProcess,
  type FromIndexProcess,
} from '../../../shared/launcher/fileIndexMessages';
import { IgnoreFile } from '../providers/ignore';

import { eraseIndex } from './erase';
import { FileIndexer, type FileIndexerDeps } from './indexer';

/** The channel to the core. */
export interface IndexChannel {
  send(message: FromIndexProcess): void;
  /** Calls `listener` with each message the core sends, unchecked. */
  listen(listener: (raw: unknown) => void): void;
}

export interface ServeIndexOptions {
  /** Ends the process. */
  exit: (code: number) => void;
  /** The native part's ways of reading and watching folders, on a Mac;
   *  in tests, what stands in for the disk and the clock. */
  indexer?: Partial<
    Pick<
      FileIndexerDeps,
      | 'read'
      | 'stat'
      | 'watch'
      | 'events'
      | 'keepOutOfBackup'
      | 'freeSpace'
      | 'clock'
      | 'breathe'
      | 'keeps'
    >
  >;
}

/** What the core is told when the index couldn't be deleted: never a
 *  path or a stack. */
const DELETE_FAILED = 'The file index couldn’t be deleted.';

/**
 * Answers the core on `channel` until told to stop or delete. Gives
 * `shutdown`, which stops the index as `stop` would, for a process told to
 * end by a signal rather than a message.
 */
export function serveIndex(
  channel: IndexChannel,
  options: ServeIndexOptions,
): { shutdown(): Promise<void> } {
  let indexer: FileIndexer | null = null;
  /** The index's folder: fixed by the first message that names one. */
  let dir: string | null = null;
  let folders: string[] = [];
  /** The Offlane folder, as the core last said. */
  let offlane: string | null = null;
  /** Once stopping or deleting, nothing else is done. */
  let ending: Promise<void> | null = null;

  const send = (message: FromIndexProcess) => {
    try {
      channel.send(message);
    } catch {
      // The core has gone: the process ends with it.
    }
  };

  const make = (at: string, home: string): FileIndexer => {
    // This process reads the folders anyway, so it waits for the Offlane
    // folder's ignore file to be read.
    const ignore = new IgnoreFile(home, null, {
      folderFile: () => searchedFolder(offlane)?.ignore ?? null,
      waitForFolder: true,
    });
    return new FileIndexer({
      dir: at,
      home,
      folders: () => folders,
      offlane: () => offlane,
      keeps: () => ignore.keeps(),
      report: (progress) => send({ type: 'progress', progress }),
      ...options.indexer,
    });
  };

  const stop = (): Promise<void> => {
    ending ??= (async () => {
      try {
        await indexer?.stop();
      } catch (error) {
        console.error('[file index] It couldn’t be stopped cleanly:', error);
      }
      send({ type: 'stopped' });
      options.exit(0);
    })();
    return ending;
  };

  const erase = (at: string): Promise<void> => {
    ending ??= (async () => {
      try {
        if (indexer) await indexer.erase();
        else await eraseIndex(at);
        send({ type: 'deleted' });
        options.exit(0);
      } catch (error) {
        console.error('[file index] It couldn’t be deleted:', error);
        send({ type: 'error', message: DELETE_FAILED });
        options.exit(1);
      }
    })();
    return ending;
  };

  channel.listen((raw) => {
    const message = checkToIndexProcess(raw);
    if (!message) {
      console.warn('[file index] A message it doesn’t know was left alone.');
      return;
    }
    if (message.type === 'ping') {
      send({ type: 'pong' });
      return;
    }
    if (ending) return;
    switch (message.type) {
      case 'start': {
        // One process, one index: another folder is never opened.
        if (dir !== null && dir !== message.dir) return;
        dir = message.dir;
        folders = message.folders;
        offlane = message.offlane ?? null;
        // Started again while open: the Offlane folder may have changed.
        indexer?.offlaneChanged();
        indexer ??= make(message.dir, message.home);
        indexer
          .start(message.fullDisk)
          .then((ok) => send({ type: 'ready', ok }))
          .catch((error) => {
            console.error('[file index] It couldn’t be started:', error);
            send({ type: 'ready', ok: false });
          });
        return;
      }
      case 'folders':
        folders = message.folders;
        indexer?.foldersChanged();
        return;
      case 'offlane':
        offlane = message.folder;
        indexer?.offlaneChanged();
        return;
      case 'lookAgain':
        indexer?.lookAgain(message.fullDisk);
        return;
      case 'stop':
        void stop();
        return;
      case 'delete':
        if (dir !== null && dir !== message.dir) return;
        dir = message.dir;
        void erase(message.dir);
        return;
    }
  });

  return {
    shutdown: async () => {
      if (ending) {
        await ending;
        return;
      }
      await stop();
    },
  };
}
