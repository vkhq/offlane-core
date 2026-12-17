// SPDX-License-Identifier: GPL-3.0-or-later
// Every migration of the Offlane folder's `support` part this Offlane
// carries: one for each step up of the support version, from version 1, so
// that a folder of any age is brought up to date through the same steps as
// everyone else's. Each lives in a file of its own here and is never edited
// once it has been released; the checks compare each with the last release.
// They are run by ../migrate.ts.
//
// There has been only version 1, so there are none yet. A change to where
// existing things go, without a higher support version, its migration here
// and a sample folder of the new version, is refused by a test.
//
// No Electron import.

/** What a migration is given. */
export interface MigrationFolders {
  /** The folder as the step before left it, at the version below this
   *  migration's: the support folder itself for the first step of an
   *  update, otherwise the copy the step before made and checked. Read
   *  it, never change it. An update of several steps in one go so goes
   *  through exactly what one step at a time would. */
  from: string;
  /** A copy of `from`, made beside it, to change into the new folder.
   *  Whatever a migration leaves alone there is kept as it was, so a
   *  migration only moves what has to move, and what a later Offlane put
   *  there, which no migration knows, is never lost. */
  into: string;
  /** The folder's key, only for a migration that opens what is locked;
   *  such a migration waits until the folder's password has been typed on
   *  this Mac. */
  key?: Buffer;
}

/** One step up of the support version. */
export interface Migration {
  /** The support version it makes; it starts from the one below. */
  to: number;
  /** The oldest support version an Offlane must know to write the folder
   *  it makes. */
  needs: number;
  /** What it does, in a few words. */
  title: string;
  /** Whether it opens locked files. Locked files are moved without being
   *  opened where that is enough, so most never do. */
  opensLocked?: boolean;
  run(folders: MigrationFolders): Promise<void>;
  /** Whether what it made holds everything it should, counted against
   *  what it was made from; it is asked right after its own run, and the
   *  folder is never swapped in otherwise. Every file is also read back
   *  whole, whatever this says. */
  check?(folders: MigrationFolders): Promise<boolean>;
}

/** Every migration, in order of the version each makes. */
export const MIGRATIONS: readonly Migration[] = [];
