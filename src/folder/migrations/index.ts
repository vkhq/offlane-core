// SPDX-License-Identifier: GPL-3.0-or-later
// Every migration of the Offlane folder's `support` part this Offlane
// carries: one for each step up of the support version, from version 1, so
// that a folder of any age is brought up to date through the same steps as
// everyone else's. Each lives in a file of its own here and is never edited
// once it has been released; the checks compare each with the last release.
//
// There has been only version 1, so there are none yet. A change to where
// existing things go, without a higher support version, its migration here
// and a sample folder of the new version, is refused by a test.
//
// No Electron import.

/** What a migration is given: the support folder as it is, never changed,
 *  and an empty folder beside it to make the new one in. */
export interface MigrationFolders {
  from: string;
  into: string;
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
  run(folders: MigrationFolders): Promise<void>;
}

/** Every migration, in order of the version each makes. */
export const MIGRATIONS: readonly Migration[] = [];
