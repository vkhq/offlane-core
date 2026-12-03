// The launcher's database has one owner: this. More than one feature keeps
// things in it, so none of them opens, closes or deletes it by itself. Each
// says when it starts using it (open) and when it is done (release); it is
// opened once for all of them, and closed only once none is using it. Only
// erase deletes it, with everything in it: for resetting the launcher, or a
// database that can't be read. No Electron import, so unit tests load it.
import { access } from 'node:fs/promises';
import path from 'node:path';

import {
  DB_FILE,
  eraseLauncherDb,
  type KeySealer,
  type LauncherDb,
  openLauncherDb,
} from './db';

/** Whether the database is open, and if it couldn't be, why. */
export type DbStatus =
  | { state: 'closed' }
  | { state: 'open' }
  | { state: 'failed'; message: string };

export interface DatabaseDeps {
  /** The launcher's folder, where the database is. */
  dir: string;
  /** Wraps the database's keys: safeStorage, in the app. */
  sealer: KeySealer;
}

export class LauncherDatabase {
  private db: LauncherDb | null = null;
  private status: DbStatus = { state: 'closed' };
  /** Opening under way, so callers at the same time share it. */
  private opening: Promise<LauncherDb | null> | null = null;
  /** Who is using it now, by name. */
  private readonly users = new Set<string>();
  /** Rises each time it is erased: what was opened before is gone. */
  private generation = 0;
  /** Told when it is erased, so nothing read from it is kept. */
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: DatabaseDeps) {}

  /** Whether it is open, or why it couldn't be. */
  state(): DbStatus {
    return this.status;
  }

  /** Whether there is a database, open or not. */
  async exists(): Promise<boolean> {
    if (this.db) return true;
    return access(path.join(this.deps.dir, DB_FILE)).then(
      () => true,
      () => false,
    );
  }

  /**
   * Opens it for `user`, if it isn't open already, and notes that `user` is
   * using it. Only with `create` is it made where there is none yet, so that
   * nothing is written to disk before something is to be kept. Null if there
   * is none, or it can't be read; then `state()` says why, for Settings.
   */
  async open(
    user: string,
    { create }: { create: boolean },
  ): Promise<LauncherDb | null> {
    const generation = this.generation;
    if (!this.db && !this.opening && !create && !(await this.exists())) {
      return null;
    }
    const db =
      this.db ??
      (await (this.opening ??= this.openNow().finally(() => {
        this.opening = null;
      })));
    // Erased while it opened: there is nothing to use.
    if (!db || db !== this.db || generation !== this.generation) return null;
    this.users.add(user);
    return db;
  }

  private async openNow(): Promise<LauncherDb | null> {
    const opened = await openLauncherDb(this.deps.dir, this.deps.sealer);
    if (!opened.ok) {
      this.status = { state: 'failed', message: opened.message };
      return null;
    }
    this.db = opened.db;
    this.status = { state: 'open' };
    return opened.db;
  }

  /** `user` is done with it. Closed once nobody is using it. */
  release(user: string): void {
    this.users.delete(user);
    if (this.users.size > 0 || !this.db) return;
    this.db.close();
    this.db = null;
    this.status = { state: 'closed' };
  }

  /** Calls `listener` whenever it is erased; returns what stops that. */
  onErase(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /**
   * Deletes it, its blobs and its keys, with everything every feature kept
   * in it, for whoever is using it: resetting the launcher, or a database
   * that can't be read. Each is told first, to drop what it read from it.
   */
  async erase(): Promise<void> {
    this.generation += 1;
    await this.opening?.catch(() => null);
    for (const listener of this.listeners) listener();
    this.users.clear();
    this.db?.close();
    this.db = null;
    await eraseLauncherDb(this.deps.dir);
    this.status = { state: 'closed' };
  }
}
