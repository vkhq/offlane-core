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
import type { LauncherDatabase } from './database';
import { SHELF_FILE } from './db';

/** Its name as a user of the database. */
const USER = 'shelf';

const UNREADABLE =
  'The shelved session couldn’t be decrypted, as the launcher’s key couldn’t be read';
const UNKEPT =
  'The session couldn’t be shelved, as the launcher’s key couldn’t be read';

export interface ShelfFileDeps {
  /** The launcher's folder, where the database is. */
  dir: string;
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state'>;
}

export class ShelfFile {
  constructor(private readonly deps: ShelfFileDeps) {}

  private get file(): string {
    return path.join(this.deps.dir, SHELF_FILE);
  }

  /**
   * The shelf kept, or null if there is none. One that can't be read with
   * the key there is now (damaged, or sealed with a key since replaced)
   * could never be, so it is deleted. Throws only when the key itself
   * couldn't be read, which may pass, so the shelf is kept for then.
   */
  async read(): Promise<Shelf | null> {
    let sealed: Buffer;
    try {
      sealed = await readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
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
      let shelf: Shelf | null = null;
      try {
        shelf = readShelf(JSON.parse(db.unseal(sealed).toString('utf8')));
      } catch (error) {
        console.warn('[launcher] The shelf couldn’t be read:', error);
      }
      if (!shelf) await this.remove();
      return shelf;
    } finally {
      this.deps.database.release(USER);
    }
  }

  /** Keeps a shelf in place of any before, making the database if there
   *  is none yet, for its key. */
  async write(shelf: Shelf): Promise<void> {
    const db = await this.deps.database.open(USER, { create: true });
    try {
      if (!db) throw new Error(UNKEPT);
      const sealed = db.seal(writeShelf(shelf));
      const half = `${this.file}.tmp`;
      await writeFile(half, sealed, { mode: 0o600 });
      await rename(half, this.file);
    } finally {
      this.deps.database.release(USER);
    }
  }

  /** Deletes the shelf; none there is no matter. */
  async remove(): Promise<void> {
    await rm(`${this.file}.tmp`, { force: true });
    await rm(this.file, { force: true });
  }
}
