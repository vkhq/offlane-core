// SPDX-License-Identifier: GPL-3.0-or-later
// The support folder's version file, and what Offlane does with what it
// finds there. It is read before anything else in the folder and is never
// locked. Its first three keys mean the same in every version, past or
// future, as they are what every Offlane must be able to read; anything else
// in it is kept as it was. No Electron, Node or React imports.

/** The support version this Offlane writes. It goes up by one only when
 *  things already there have to move, each step with exactly one migration;
 *  a new kind or a new field leaves it. */
export const SUPPORT_VERSION = 1;

/** The oldest support version an Offlane must know to write a folder this
 *  one made. It goes up only with a change older versions would damage. */
export const SUPPORT_NEEDS = 1;

/** The version file's name, in the support folder. */
export const VERSION_FILE = 'version.json';

/** The largest version file that is read: it is small, and anything bigger
 *  wasn't made by Offlane. */
export const MAX_VERSION_BYTES = 64 * 1024;

/** The most migrations a version file's list keeps. */
export const MAX_MIGRATED = 1000;

/** One migration that was run on the folder. */
export interface Migrated {
  from: number;
  to: number;
  /** The app version that ran it. */
  by: string;
  /** When, as an ISO 8601 time. */
  at: string;
}

/** What the version file says. */
export interface VersionFile {
  version: number;
  needs: number;
  /** The app version that last wrote the file. */
  writtenBy: string;
  migrated: Migrated[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A support version: a whole number from 1, as large as can be held
 *  exactly. */
const isVersion = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** An app version as it is written in the file: short, and plain. */
const APP_VERSION = /^[0-9A-Za-z.+-]{1,64}$/;

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * The version file read as untrusted: null where it isn't one, which is
 * told apart from a missing file by whoever read it. `needs` above
 * `version` can't be, as no folder needs more than it is. An entry of the
 * migrated list that isn't sound is dropped, as the list is only a record.
 */
export function readVersionFile(value: unknown): VersionFile | null {
  if (!isObject(value)) return null;
  const { version, needs, writtenBy, migrated } = value;
  if (!isVersion(version) || !isVersion(needs) || needs > version) return null;
  if (typeof writtenBy !== 'string' || !APP_VERSION.test(writtenBy)) {
    return null;
  }
  const list: Migrated[] = [];
  for (const entry of Array.isArray(migrated) ? migrated : []) {
    if (list.length >= MAX_MIGRATED) break;
    if (!isObject(entry)) continue;
    const { from, to, by, at } = entry;
    if (!isVersion(from) || !isVersion(to) || to !== from + 1) continue;
    if (typeof by !== 'string' || !APP_VERSION.test(by)) continue;
    if (typeof at !== 'string' || !ISO_TIME.test(at)) continue;
    list.push({ from, to, by, at });
  }
  return { version, needs, writtenBy, migrated: list };
}

/** The keys this Offlane writes in the version file itself. */
const OWN_KEYS = new Set(['version', 'needs', 'writtenBy', 'migrated']);

/** The version file a new folder starts with, written by `appVersion`. */
export function newVersionFile(appVersion: string): VersionFile {
  return {
    version: SUPPORT_VERSION,
    needs: SUPPORT_NEEDS,
    writtenBy: appVersion,
    migrated: [],
  };
}

/**
 * The version file after one migration, from what was there: every key this
 * Offlane doesn't know is kept as it was, the first three keys first, and
 * the migration is added to the list. `previous` is the file's parsed JSON.
 */
export function afterMigration(
  previous: object,
  step: { to: number; needs: number; by: string; at: Date },
): Record<string, unknown> {
  const read = readVersionFile(previous);
  if (!read || step.to !== read.version + 1 || step.needs > step.to) {
    throw new Error('Not a step from this version');
  }
  const rest = Object.fromEntries(
    Object.entries(previous).filter(([key]) => !OWN_KEYS.has(key)),
  );
  return {
    version: step.to,
    needs: Math.max(read.needs, step.needs),
    writtenBy: step.by,
    migrated: [
      ...read.migrated,
      {
        from: read.version,
        to: step.to,
        by: step.by,
        at: step.at.toISOString(),
      },
    ].slice(-MAX_MIGRATED),
    ...rest,
  };
}

/** What Offlane does with the version file it found. */
export type VersionDecision =
  /** The same version: carry on. */
  | { action: 'carry-on' }
  /** An older version: run the migrations from `from` to `to`, in order. */
  | { action: 'migrate'; from: number; to: number }
  /** A newer version that this Offlane may still write: carry on with what
   *  it knows, and leave the version file and the rest alone. */
  | { action: 'carry-on-newer'; version: number }
  /** A newer version this Offlane may not write: write nothing, carry on
   *  with the working copy, and ask for an update. */
  | { action: 'newer'; version: number; needs: number }
  /** No version file or a damaged one: work the version out from the files
   *  and ask before changing anything. Never taken for an empty folder. */
  | { action: 'work-out' };

/**
 * What to do with the version file found in a folder: `found` is null where
 * there was none or it couldn't be read. `known` is the support version and
 * the migrations this Offlane carries, which tests may set.
 */
export function decideVersion(
  found: VersionFile | null,
  known: number = SUPPORT_VERSION,
): VersionDecision {
  if (!found) return { action: 'work-out' };
  if (found.version === known) return { action: 'carry-on' };
  if (found.version < known) {
    return { action: 'migrate', from: found.version, to: known };
  }
  if (found.needs <= known) {
    return { action: 'carry-on-newer', version: found.version };
  }
  return { action: 'newer', version: found.version, needs: found.needs };
}

/** What a support folder holds at its top: the names of its entries. */
export interface FolderTop {
  names: readonly string[];
}

/** The names a version 1 support folder may have at its top, besides the
 *  kinds' folders. */
const VERSION_1_NAMES = new Set([
  'README.txt',
  'version.json',
  'folder.json',
  'contents.json',
  'settings.json',
  'this-mac.json',
  'shortcuts.json',
  'learnt.locked',
  'ignore',
  'scripts',
  'extensions',
  'widgets',
  'extension-data',
  'quicklinks',
  'schemes',
  'layouts',
  'sessions',
  'choices',
  'snippets',
  'recipes',
  'rules',
  'pad',
  'pad-pictures',
  'signatures',
  'history',
]);

/**
 * The support version a folder without a sound version file is worked out
 * to be, from the names at its top, and whether it holds anything at all.
 * Version 1 is the only one there has been, so any folder with Offlane's
 * names is taken as version 1; one with none of them is `unknown`, which is
 * still never treated as empty. Either way the person is asked before
 * anything is changed.
 */
export function workOutVersion(
  top: FolderTop,
): { version: number; sure: boolean } | { version: 'unknown' } {
  const ours = top.names.filter((name) => VERSION_1_NAMES.has(name));
  if (ours.length === 0) return { version: 'unknown' };
  // folder.json is made with the folder, so a folder that has it was
  // surely Offlane's; anything less is a good guess, not a sure one.
  return { version: 1, sure: ours.includes('folder.json') };
}
