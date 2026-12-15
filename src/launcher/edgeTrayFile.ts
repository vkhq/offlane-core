// SPDX-License-Identifier: GPL-3.0-or-later
// Where the files in the Top-Edge Tray are kept: one file beside the
// launcher's database, sealed with its key (see db.ts), as the names of the
// files say what the person was working on. The one owner of that file:
// only this writes or deletes it, and the database's own erase takes it
// too, as nothing could read it without the key. Written whole or not at
// all. No Electron import, so unit tests load it.
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type EdgeTrayItem,
  readEdgeTray,
  writeEdgeTray,
} from '../../shared/launcher/edgeTray';
import {
  HELD_CHANGE,
  judgeSealed,
  noteNewer,
  sealedNewer,
  setAside,
} from '../storage/kept';
import type { LauncherDatabase } from './database';
import { EDGE_TRAY_FILE } from './db';

/** Its name as a user of the database. */
const USER = 'edge-tray';

const UNREADABLE =
  'The tray couldn’t be decrypted, as the launcher’s key couldn’t be read';
const UNKEPT =
  'The tray couldn’t be saved, as the launcher’s key couldn’t be read';

export interface EdgeTrayFileDeps {
  /** The launcher's folder, where the database is. */
  dir: string;
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state' | 'onErase'>;
}

export class EdgeTrayFile {
  /** Set when the file is a newer Offlane's: it is left as it is, and
   *  nothing is written over it until Offlane is updated. */
  private held = false;

  constructor(private readonly deps: EdgeTrayFileDeps) {
    // Resetting the launcher deletes the file with the rest, so there is
    // nothing of a newer Offlane's left to keep as it was.
    deps.database.onErase(() => {
      this.held = false;
    });
  }

  private get file(): string {
    return path.join(this.deps.dir, EDGE_TRAY_FILE);
  }

  /**
   * What the tray holds; none if nothing is kept. What can't be read with
   * the key there is now (damaged, or sealed with a key since replaced)
   * is set aside; what a newer Offlane sealed is left as it is. Throws only
   * when the key itself couldn't be read, which may pass, so the tray is
   * kept for then.
   */
  async read(): Promise<EdgeTrayItem[]> {
    let sealed: Buffer;
    try {
      sealed = await readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    if (sealedNewer(sealed)) return this.hold();
    const db = await this.deps.database.open(USER, { create: false });
    try {
      if (!db) {
        if (this.deps.database.state().state === 'failed') {
          throw new Error(UNREADABLE);
        }
        // No database, so no key: what is there was sealed with one gone.
        await this.remove();
        return [];
      }
      const judged = judgeSealed(sealed, (data) => db.unseal(data), {
        marker: 'v',
      });
      if (judged.state === 'newer') return this.hold();
      const items = judged.state === 'read' ? readEdgeTray(judged.value) : null;
      if (!items) {
        console.warn('[launcher] The tray couldn’t be read.');
        await setAside(this.file);
      } else if (items.length === 0) {
        await this.remove();
      }
      return items ?? [];
    } finally {
      this.deps.database.release(USER);
    }
  }

  /** Keeps these in place of what was kept, making the database if there
   *  is none yet, for its key. With none, nothing is kept at all. */
  async write(items: readonly EdgeTrayItem[]): Promise<void> {
    // What is put in the tray must be kept, so nothing is while it can't.
    if (this.held) throw new Error(HELD_CHANGE);
    if (items.length === 0) return this.remove();
    const db = await this.deps.database.open(USER, { create: true });
    try {
      if (!db) throw new Error(UNKEPT);
      const sealed = db.seal(writeEdgeTray(items));
      const half = `${this.file}.tmp`;
      await writeFile(half, sealed, { mode: 0o600 });
      await rename(half, this.file);
    } finally {
      this.deps.database.release(USER);
    }
  }

  /** Deletes what is kept; none there is no matter. */
  async remove(): Promise<void> {
    if (this.held) return;
    await rm(`${this.file}.tmp`, { force: true });
    await rm(this.file, { force: true });
  }

  private hold(): EdgeTrayItem[] {
    noteNewer(this.file);
    this.held = true;
    return [];
  }
}
