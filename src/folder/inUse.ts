// SPDX-License-Identifier: GPL-3.0-or-later
// Which Offlane folder is in use now, for the parts that keep out of it
// (shared/folder/keptOut.ts): AI apps' paths, folder rules, recipes, Disk
// Tidy, Batch Rename, and Erase All with every Reset. They ask here as
// each thing is done, so a folder chosen, moved or let go of later is
// kept out from then on.
//
// This only says where the folder is, and lets it go: whoever starts the
// folder's owner (./saver.ts) tells it where the folder is and how to stop
// using it. It never writes in the folder. Nothing is kept out until then.
//
// No Electron import.
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  type FolderInUse,
  inSupport,
  leftAlone,
} from '../../shared/folder/keptOut';

/** How the folder in use is let go of: the owner saves what waits and
 *  stops, and the folder is forgotten so the next start doesn't use it. */
export type StopUsing = () => Promise<void>;

/** Where a path really is, links followed; null where it isn't there. */
function realOf(file: string): string | null {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}

export class OfflaneFolderInUse {
  #folder: FolderInUse | null = null;
  #stop: StopUsing | null = null;
  /** Uses one at a time, so a folder let go of is never taken back by a
   *  `use` that was looking for its real path meanwhile. */
  #turn = 0;

  /** The folder in use, or null. */
  now(): FolderInUse | null {
    return this.#folder;
  }

  /**
   * The Offlane folder is in use from now on, at `root`, which must be
   * absolute; `stop` lets it go. Where it really is, links followed, is
   * kept too, so a path reached either way is kept out.
   */
  async use(root: string, stop: StopUsing): Promise<void> {
    if (typeof root !== 'string' || !path.isAbsolute(root)) {
      throw new Error('The Offlane folder must be given.');
    }
    const turn = (this.#turn += 1);
    const real = await realpath(root).catch(() => null);
    if (turn !== this.#turn) return;
    this.#folder = real && real !== root ? { root, real } : { root };
    this.#stop = stop;
  }

  /**
   * Stops using the folder: its owner stops, and nothing is kept out any
   * more. Nothing happens when none is in use. The folder is forgotten
   * only once its owner has stopped, so nothing goes on writing in a
   * folder that is no longer kept out; if stopping fails, it stays in use
   * and the failure is passed on.
   */
  async stopUsing(): Promise<void> {
    const stop = this.#stop;
    if (!stop) return;
    this.#turn += 1;
    await stop();
    if (this.#stop === stop) {
      this.#folder = null;
      this.#stop = null;
    }
  }

  /** Whether `file` is in the folder's `support`, as written or where it
   *  really is. Asked as things are started, which wait for no folder:
   *  finding where a path really is only asks the disk the path is on. */
  inSupport = (file: string): boolean => {
    const folder = this.#folder;
    if (!folder) return false;
    if (inSupport(file, folder)) return true;
    const real = realOf(file);
    return real !== null && inSupport(real, folder);
  };

  /** Whether Disk Tidy and Batch Rename must leave `file` alone, as
   *  written or where it really is. */
  leftAlone = (file: string): boolean => {
    const folder = this.#folder;
    if (!folder) return false;
    if (leftAlone(file, folder)) return true;
    const real = realOf(file);
    return real !== null && leftAlone(real, folder);
  };
}
