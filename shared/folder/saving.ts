// SPDX-License-Identifier: GPL-3.0-or-later
// What the part that saves to the Offlane folder decides, without touching
// the disk: how long it waits after a change before it writes, how the
// folder stands, and what a fault met on the way says about the whole
// folder rather than one file. No Electron, Node or React imports: the app's
// pages read the same states.
import { isKind, KINDS, type Kind } from './kinds';
import { folderIdOf, SUPPORT, SUPPORT_FILES } from './layout';
import { isOneFile, ONE_FILES, type OneFile } from './oneFiles';
import type { VersionDecision } from './version';

/** A part of the folder the owner writes: a kind with one file for each
 *  item, or a part that is one file at the top of `support`. */
export type Part = Kind | OneFile;

export const isPart = (value: unknown): value is Part =>
  isKind(value) || isOneFile(value);

/** How long the owner waits before it writes. Things made by hand are
 *  saved soon after their last change; Pad, while someone is typing, less
 *  often; History when a run ends, or a minute after its last change; and
 *  learnt ranking, which changes with nearly every search, at most every
 *  fifteen minutes. */
export const SAVE_WAIT_MS = {
  soon: 2_000,
  typing: 10_000,
  history: 60_000,
  learnt: 15 * 60_000,
} as const;

/**
 * When a part is written after a change:
 *
 * - `after`: that long after its last change. A later change waits again
 *   from the start, so a burst of changes is one write.
 * - `every`: no sooner than that long after it was last written. A later
 *   change joins the write already waiting, so changes that never stop
 *   still don't write more often.
 */
export type Pace = { after: number } | { every: number };

export function paceOf(part: Part): Pace {
  switch (part) {
    case 'pad':
    case 'padPicture':
      return { after: SAVE_WAIT_MS.typing };
    case 'history':
      return { after: SAVE_WAIT_MS.history };
    case 'learnt':
      return { every: SAVE_WAIT_MS.learnt };
    default:
      return { after: SAVE_WAIT_MS.soon };
  }
}

/**
 * When a change made `now` is written. `waiting` is when a write already
 * waiting for the same file is due, if one is; `written` is when the file
 * was last written, if it has been since the start.
 */
export function dueAt(
  pace: Pace,
  now: number,
  waiting: number | null,
  written: number | null,
): number {
  if ('after' in pace) return now + pace.after;
  if (waiting !== null) return waiting;
  return written === null ? now : Math.max(now, written + pace.every);
}

/** The kinds that are written at once when a run ends, without waiting:
 *  a run's History is whole then, and nothing more is added to it soon. */
export const SAVED_WHEN_RUN_ENDS: ReadonlySet<Part> = new Set(['history']);

/** How long Offlane may spend saving as it quits. What is left is saved at
 *  the next start, as the two copies are compared then. */
export const QUIT_SAVE_MS = 2_000;

/** How often a folder that can't be used now is looked at again: a disk
 *  plugged back in, space made, or permission given. */
export const LOOK_AGAIN_MS = 60_000;

/**
 * How the folder stands. In every state but `ready`, Offlane carries on
 * with its working copy and says what's wrong in Settings.
 *
 * - `none`: no folder yet, or not looked at yet.
 * - `away`: not there (a disk unplugged, the folder moved or deleted).
 * - `locked`: what is private waits for the folder's password on this Mac;
 *   the rest is saved.
 * - `refused`: macOS, or the folder's permissions, said no, or its disk
 *   can't be written.
 * - `full`: its disk is full.
 * - `newer`: it needs a newer Offlane to be written.
 * - `migrating`: an update is converting it, and nothing else writes.
 * - `elsewhere`: another Mac uses it; nothing is written until the person
 *   says to use it here.
 * - `damaged`: its own files can't be read, or it has no version file, so
 *   nothing is written until the person says what to do.
 * - `restore`: this Mac's working copy can't be read, so nothing is
 *   written, and Offlane offers to bring everything back from the folder.
 */
export const FOLDER_STATES = [
  'none',
  'ready',
  'away',
  'locked',
  'refused',
  'full',
  'newer',
  'migrating',
  'elsewhere',
  'damaged',
  'restore',
] as const;

export type FolderState = (typeof FOLDER_STATES)[number];

/** The states in which nothing at all is written to the folder. */
export const WRITES_NOTHING: ReadonlySet<FolderState> = new Set([
  'none',
  'away',
  'refused',
  'full',
  'newer',
  'migrating',
  'elsewhere',
  'damaged',
  'restore',
]);

/** States that may pass by themselves, and are looked at again. */
export const LOOKED_AT_AGAIN: ReadonlySet<FolderState> = new Set([
  'away',
  'refused',
  'full',
]);

/** What to say of each, for Settings. Never a path. */
export const FOLDER_STATE_WORDS: Readonly<Record<FolderState, string>> = {
  none: 'No Offlane folder yet.',
  ready: 'Saved to your Offlane folder.',
  away: 'Your Offlane folder can’t be found. Offlane carries on, and saves to it when it’s back.',
  locked:
    'Type your Offlane folder’s password on this Mac to save what’s private to it.',
  refused: 'Offlane isn’t allowed to save to your Offlane folder.',
  full: 'The disk with your Offlane folder is full.',
  newer: 'Your Offlane folder needs a newer version of Offlane.',
  migrating: 'Updating your folder…',
  elsewhere: 'Another Mac is using your Offlane folder.',
  damaged: 'Your Offlane folder needs checking before Offlane saves to it.',
  restore: 'Offlane can bring back what you had from your Offlane folder.',
};

/**
 * The state a fault met while reading or writing in the folder leaves it
 * in, or null for a fault of one file alone (a link in its place, a file too
 * big), which leaves the folder as it was and is counted instead.
 */
export function stateOfFault(fault: string): FolderState | null {
  switch (fault) {
    case 'away':
      return 'away';
    case 'refused':
    case 'read-only':
      return 'refused';
    case 'full':
      return 'full';
    default:
      return null;
  }
}

/** What checking the folder at start found, as the part that saves reads
 *  it: the folder's own check, then its version file. */
export type FolderFound =
  | { check: 'away' | 'refused' | 'not-offlane' | 'damaged' }
  | { check: 'ready'; version: VersionDecision };

/**
 * The state the folder starts in, from what was found, before the Mac that
 * uses it is looked at. A folder that isn't an Offlane folder any more, or
 * whose version can't be read, is never written to: it is never taken for
 * an empty one.
 */
export function stateAtStart(found: FolderFound): FolderState {
  switch (found.check) {
    case 'away':
      return 'away';
    case 'refused':
      return 'refused';
    case 'not-offlane':
    case 'damaged':
      return 'damaged';
    case 'ready':
      break;
  }
  switch (found.version.action) {
    case 'carry-on':
    case 'carry-on-newer':
      return 'ready';
    case 'migrate':
      return 'migrating';
    case 'newer':
      return 'newer';
    case 'work-out':
      return 'damaged';
  }
}

/** Whether what is private can be saved: the folder's key is on this Mac,
 *  the folder has no password yet, or it has one this Mac hasn't been
 *  given. */
export type PrivateState = 'saved' | 'no-password' | 'locked';

/** What to say of each. */
export const PRIVATE_WORDS: Readonly<Record<PrivateState, string>> = {
  saved: 'What’s private is locked with your password.',
  'no-password':
    'Snippets, notes, recipes, signatures and History aren’t saved to the folder until you set a password.',
  locked:
    'Type your Offlane folder’s password on this Mac to save what’s private.',
};

// ---- The folder's own file

/** In `folder.json`: the Mac that uses the folder, by its id. */
export const USED_BY = 'usedBy';
/** In `folder.json`: the folder's key, locked by its password. */
export const KEY_LOCK = 'keyLock';

/** What `folder.json` says, as the part that saves reads it. */
export interface FolderFile {
  id: string;
  /** The Mac that uses the folder, or null where none was named yet. One
   *  named in a way this Offlane can't read is never taken for this Mac. */
  usedBy: string | null;
  /** The key's lock, still to be read; undefined where there is none. */
  keyLock: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A Mac's id as it is written: short, and plain. */
const MAC_ID = /^[0-9a-z-]{1,64}$/;

/** `folder.json` read as untrusted; null where it has no sound id. */
export function readFolderFile(value: unknown): FolderFile | null {
  if (!isRecord(value)) return null;
  const id = folderIdOf(value);
  if (!id) return null;
  const used = value[USED_BY];
  return {
    id,
    usedBy:
      used === undefined || used === null
        ? null
        : typeof used === 'string' && MAC_ID.test(used)
          ? used
          : 'unknown',
    keyLock: value[KEY_LOCK],
  };
}

/** `folder.json` naming `macId` as the Mac that uses it, from what was
 *  there: every other key is kept as it was, in its place. */
export function claimFolderFile(
  previous: Record<string, unknown>,
  macId: string,
): Record<string, unknown> {
  if (!MAC_ID.test(macId)) throw new Error('Not a Mac’s id');
  // Kept as pairs and made into an object at the end, so that a key such
  // as __proto__ from the file is kept as a key like any other.
  const out: [string, unknown][] = Object.entries(previous).map(
    ([key, value]) => [key, key === USED_BY ? macId : value],
  );
  if (!Object.hasOwn(previous, USED_BY)) out.push([USED_BY, macId]);
  return Object.fromEntries(out);
}

/** `folder.json` holding `lock` as the folder's key's lock, from what was
 *  there: every other key is kept as it was, in its place, as a later
 *  Offlane may have added some. */
export function lockedFolderFile(
  previous: Record<string, unknown>,
  lock: Record<string, unknown>,
): Record<string, unknown> {
  if (!isRecord(lock)) throw new Error('Not a key’s lock');
  // Kept as pairs and made into an object at the end, as above.
  const out: [string, unknown][] = Object.entries(previous).map(
    ([key, value]) => [key, key === KEY_LOCK ? lock : value],
  );
  if (!Object.hasOwn(previous, KEY_LOCK)) out.push([KEY_LOCK, lock]);
  return Object.fromEntries(out);
}

// ---- contents.json

/** The name a part has in `contents.json`: its folder, or its file, as a
 *  person looking in `support` sees it. */
export function contentsName(part: Part): string {
  return isOneFile(part) ? ONE_FILES[part].name : KINDS[part].folder;
}

/** The form `contents.json` is written in. */
const CONTENTS_FORM = 1;

/**
 * `contents.json` as it is written: how many files each part should hold,
 * so that a copy of the folder that came over cut short can be noticed.
 * Only a count: nothing relies on it, and it is made again at each save.
 * `counts` holds the parts counted now, by their names in the file; a part
 * not counted now (a locked one without the key, or one that hasn't
 * joined) keeps what the file said, as do keys a later Offlane added. It
 * holds no time, so an unchanged count never writes the file again.
 */
export function contentsFile(
  previous: unknown,
  counts: ReadonlyMap<string, number>,
): Record<string, unknown> {
  const before =
    typeof previous === 'object' &&
    previous !== null &&
    !Array.isArray(previous)
      ? (previous as Record<string, unknown>)
      : {};
  const oldParts =
    typeof before.parts === 'object' &&
    before.parts !== null &&
    !Array.isArray(before.parts)
      ? (before.parts as Record<string, unknown>)
      : {};
  // Kept as pairs and made into objects at the end, so a key such as
  // __proto__ from the file stays an ordinary key.
  const parts: [string, unknown][] = [];
  for (const [name, count] of Object.entries(oldParts)) {
    parts.push([name, counts.has(name) ? counts.get(name) : count]);
  }
  for (const name of [...counts.keys()].sort()) {
    if (!Object.hasOwn(oldParts, name)) parts.push([name, counts.get(name)]);
  }
  const out: [string, unknown][] = [
    [
      'format',
      Math.max(CONTENTS_FORM, isWhole(before.format) ? before.format : 0),
    ],
    [
      'needs',
      Math.max(CONTENTS_FORM, isWhole(before.needs) ? before.needs : 0),
    ],
    ['parts', Object.fromEntries(parts)],
  ];
  for (const [key, value] of Object.entries(before)) {
    if (key !== 'format' && key !== 'needs' && key !== 'parts') {
      out.push([key, value]);
    }
  }
  return Object.fromEntries(out);
}

const isWhole = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Where `contents.json` is, from the Offlane folder. */
export const CONTENTS_PATH = `${SUPPORT}/${SUPPORT_FILES.contents}`;
