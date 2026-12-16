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
  /** What is done before the folder is let go of, in the order given. */
  readonly #before = new Set<() => Promise<void>>();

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
    // In use at once, as written, so it is kept out and can be let go of
    // while its real path is still being found. That path is added only if
    // this is still the folder in use: one let go of, or replaced,
    // meanwhile is never taken back.
    const folder: FolderInUse = { root };
    this.#folder = folder;
    this.#stop = stop;
    const real = await realpath(root).catch(() => null);
    if (this.#folder === folder && real && real !== root) {
      this.#folder = { root, real };
    }
  }

  /**
   * Adds something done each time before the folder is let go of, while
   * it is still in use: scripts copied back out of it. If it fails, the
   * folder isn't let go of. Gives what removes it again.
   */
  beforeStopping(step: () => Promise<void>): () => void {
    this.#before.add(step);
    return () => {
      this.#before.delete(step);
    };
  }

  /**
   * Stops using the folder: what must be done first is done, its owner
   * stops, and nothing is kept out any more. Nothing happens when none is
   * in use. The folder is forgotten only once its owner has stopped, so
   * nothing goes on writing in a folder that is no longer kept out; if
   * anything before that fails, it stays in use and the failure is passed
   * on.
   */
  async stopUsing(): Promise<void> {
    const stop = this.#stop;
    if (!stop) return;
    for (const step of [...this.#before]) await step();
    // Another folder came into use meanwhile: that one isn't let go of.
    if (this.#stop !== stop) return;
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
