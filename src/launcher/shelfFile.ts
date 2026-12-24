// SPDX-License-Identifier: GPL-3.0-or-later
// Where the apps last shelved are kept: one file beside the launcher's
// database, sealed with its key (see db.ts), as the tabs and window titles in
// it say as much as a browser's history. The one owner of that file: only
// this writes or deletes it, and the database's own erase takes it too, as
// nothing could read it without the key. Written whole or not at all. No
// Electron import, so unit tests load it.
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { readShelf, type Shelf, writeShelf } from '../../shared/launcher/shelf';
import {
  HELD_CHANGE,
  judgeSealed,
  noteNewer,
  sealedNewer,
  setAside,
} from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';
import type { LauncherDatabase } from './database';
import { SHELF_FILE } from './db';

/** Its name as a user of the database. */
const USER = 'shelf';

const UNREADABLE =
  'The shelved session couldn’t be decrypted, as the launcher’s key couldn’t be read';
const UNKEPT =
  'The session couldn’t be shelved, as the launcher’s key couldn’t be read';
const ERASED = 'The session couldn’t be shelved, as the launcher was reset';

export interface ShelfFileDeps {
  /** The launcher's folder, where the database is. */
  dir: string;
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state' | 'onErase'>;
}

export class ShelfFile {
  /** Set when the file is a newer Offlane's: it is left as it is, and
   *  nothing is written over it until Offlane is updated. */
  private held = false;
  /** Writes in the order they were made, one at a time. */
  private writing: Promise<void> = Promise.resolve();
  /** Bumped by each erase, so what was asked for before it isn't kept. */
  private erased = 0;

  constructor(private readonly deps: ShelfFileDeps) {
    // Resetting the launcher deletes the file with the rest, so there is
    // nothing of a newer Offlane's left to keep as it was.
    deps.database.onErase(() => {
      this.held = false;
      this.erased += 1;
    });
  }

  private get file(): string {
    return path.join(this.deps.dir, SHELF_FILE);
  }

  /**
   * The shelf kept, or null if there is none. One that can't be read with
   * the key there is now (damaged, or sealed with a key since replaced) is
   * set aside; one a newer Offlane sealed is left as it is. Throws only
   * when the key itself couldn't be read, which may pass, so the shelf is
   * kept for then.
   */
  async read(): Promise<Shelf | null> {
    let sealed: Buffer;
    try {
      sealed = await readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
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
        return null;
      }
      const judged = judgeSealed(sealed, (data) => db.unseal(data), {
        marker: 'v',
      });
      if (judged.state === 'newer') return this.hold();
      const shelf = judged.state === 'read' ? readShelf(judged.value) : null;
      if (!shelf) {
        console.warn('[launcher] The shelf couldn’t be read.');
        await setAside(this.file);
      }
      return shelf;
    } finally {
      this.deps.database.release(USER);
    }
  }

  /** Keeps a shelf in place of any before, making the database if there
   *  is none yet, for its key. */
  write(shelf: Shelf): Promise<void> {
    const { erased } = this;
    const write = this.writing.then(() => this.writeNow(shelf, erased));
    // The next write waits for this one whether or not it worked.
    this.writing = write.catch(() => {});
    return write;
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.writing);
  }

  private async writeNow(shelf: Shelf, erased: number): Promise<void> {
    if (erased !== this.erased) throw new Error(ERASED);
    // Apps closed to be shelved must be kept, so none are while they can't.
    if (this.held) throw new Error(HELD_CHANGE);
    const db = await this.deps.database.open(USER, { create: true });
    try {
      if (!db) throw new Error(UNKEPT);
      const sealed = db.seal(writeShelf(shelf));
      const half = `${this.file}.tmp`;
      await writeFile(half, sealed, { mode: 0o600 });
      await rename(half, this.file);
      // Erased even as it was moved into place: it goes with the rest.
      if (erased !== this.erased) {
        await this.remove();
        throw new Error(ERASED);
      }
    } finally {
      this.deps.database.release(USER);
    }
  }

  /** Deletes the shelf; none there is no matter. */
  async remove(): Promise<void> {
    if (this.held) return;
    await rm(`${this.file}.tmp`, { force: true });
    await rm(this.file, { force: true });
  }

  private hold(): null {
    noteNewer(this.file);
    this.held = true;
    return null;
  }
}
