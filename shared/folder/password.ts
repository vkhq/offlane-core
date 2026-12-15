// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's password, as a face shows it: what may be one, why
// the folder's key or a locked file couldn't be opened, and what is said
// when a password is made. The folder's private things are locked with a
// random key; the password locks that key, and each Mac keeps the key once
// the password has been typed there. No Electron, Node or React imports, so
// the core, the app's pages and the unit tests all load it.
import { passwordProblem } from '../launcher/backup';

/** The shortest password the folder's key is locked with: as for backups. */
export { MIN_PASSWORD as MIN_FOLDER_PASSWORD } from '../launcher/backup';

/** Why something can't be the folder's password; null if it can. The same
 *  rules as a backup's, so a person meets one set of them. */
export const folderPasswordProblem = (password: string): string | null =>
  passwordProblem(password);

/** Why the folder's key couldn't be opened with a password. */
export type FolderKeyProblem =
  /** The folder has no key locked by a password yet. */
  | 'none'
  /** A newer Offlane locked it, in a way this one doesn't know. */
  | 'newer'
  /** The password isn't the one it was locked with. */
  | 'password'
  /** The password is right, but what holds the key was changed or cut
   *  short, or belongs to another folder. */
  | 'damaged';

/** What to say for each. Never anything of the folder, its key or the
 *  password. */
export const FOLDER_KEY_PROBLEMS: Record<FolderKeyProblem, string> = {
  none: 'This folder has no password yet',
  newer: 'This folder’s password was set by a newer version of Offlane',
  password: 'That isn’t this folder’s password',
  damaged: 'This folder’s key is damaged, and can’t be read',
};

/** Why one locked file in the folder couldn't be opened. */
export type LockedFileProblem =
  /** It isn't a locked file at all. */
  | 'not-locked'
  /** A newer Offlane locked it, in a way this one doesn't know. */
  | 'newer'
  /** It was changed, cut short, locked with another key, or put in the
   *  place of another file. */
  | 'damaged';

/** What to say for each. Never anything of the file. */
export const LOCKED_FILE_PROBLEMS: Record<LockedFileProblem, string> = {
  'not-locked': 'This isn’t a locked Offlane file',
  newer: 'This was saved by a newer version of Offlane',
  damaged: 'This is damaged, and can’t be read',
};

/** Said when a password is made, so nobody learns it too late. */
export const FORGOTTEN_PASSWORD_NOTE =
  'If you forget it, nobody can open what’s locked in this folder, us included. Only the Mac using the folder can set a new one.';
