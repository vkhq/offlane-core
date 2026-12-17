// SPDX-License-Identifier: GPL-3.0-or-later
// What updating the Offlane folder's `support` part to a newer support
// version decides, as pure functions: which migrations run, in what order;
// what to do next with a swap a stop left half-done; which copies from
// before an update this Mac still keeps; and what is said of an update, for
// Settings. The work itself is in the core (src/folder/migrate.ts).
//
// An update is made beside the folder's `support`, under a hidden name, and
// swapped in only once it is checked, from a short written list of what
// goes where. The list is in the Offlane folder itself, beside `support`,
// so whichever Mac opens the folder next finishes the swap before anything
// reads it. No Electron, Node or React imports: the app's pages load it.

/** The new `support` while it is made, beside the old one. In an update
 *  of several steps, each step but the last makes its copy under this
 *  name followed by `-` and the version it makes (see `stagedFor`). */
export const STAGED = '.offlane-support-next';

/** The hidden name of the copy one step of an update makes: the last
 *  step's is `STAGED` itself, which the swap moves in. */
export function stagedFor(to: number, last: boolean): string {
  return last ? STAGED : `${STAGED}-${to}`;
}

/** Whether a name at the top of the folder is one step's copy that isn't
 *  the last: such a copy is only ever cleared away. */
export function isStepCopy(name: string): boolean {
  return /^\.offlane-support-next-[1-9][0-9]{0,8}$/.test(name);
}

/** What is being cleared away of a swap is first given this name, then
 *  `-` and 12 hex characters of its own, so nothing moved later to where
 *  it was can land on a folder half emptied. */
export const GONE = '.offlane-support-gone';

/** The name of one folder being cleared away, from its random part. */
export function goneName(random: string): string {
  return `${GONE}-${random}`;
}

/** Whether a name at the top of the folder is one being cleared away. */
export function isGone(name: string): boolean {
  return /^\.offlane-support-gone-[0-9a-f]{12}$/.test(name);
}

/** The old `support` once it is moved aside for the new one. */
export const ASIDE = '.offlane-support-before';
/** The list of what goes where, written before the swap begins and taken
 *  away once it is over. */
export const SWAP_LIST = '.offlane-support-swap.json';
/** The most a swap list may hold: a version file and a little more. */
export const MAX_SWAP_LIST_BYTES = 96 * 1024;

/** How long a copy of `support` from before an update is kept on this Mac,
 *  for Settings to put back. */
export const BEFORE_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** One migration, as far as choosing which to run needs to know. */
export interface MigrationStep {
  /** The support version it makes, from the one below. */
  to: number;
  /** The oldest support version an Offlane must know to write the folder
   *  it makes. */
  needs: number;
}

const isVersion = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * The migrations that take a folder from support version `from` to `to`,
 * in order: exactly one for each step up. Null where one is missing, there
 * are two for one step, or one needs more than it makes, so nothing runs
 * at all rather than part of the way.
 */
export function stepsBetween<T extends MigrationStep>(
  from: number,
  to: number,
  migrations: readonly T[],
): T[] | null {
  if (!isVersion(from) || !isVersion(to) || from >= to) return null;
  const steps: T[] = [];
  for (let version = from + 1; version <= to; version += 1) {
    const found = migrations.filter((each) => each.to === version);
    if (found.length !== 1) return null;
    const [step] = found;
    if (!isVersion(step.needs) || step.needs > step.to) return null;
    steps.push(step);
  }
  return steps;
}

/** The written list of what goes where, for one swap. */
export interface SwapList {
  v: 1;
  /** The folder it is for, by its id: a list in another folder's place is
   *  never acted on. */
  folderId: string;
  /** What the swap is for: an update to a newer support version, or a
   *  copy from before one put back. */
  why: 'update' | 'put-back';
  /** The support version before, and after. */
  from: number;
  to: number;
  /** The version file to write once the new `support` is in place, as
   *  text; null where the new `support` already holds the right one. */
  versionFile: string | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A swap list read as untrusted; null where it isn't one. */
export function readSwapList(value: unknown): SwapList | null {
  if (!isObject(value)) return null;
  const { v, folderId, why, from, to, versionFile } = value;
  if (v !== 1) return null;
  if (typeof folderId !== 'string' || folderId.length === 0) return null;
  if (folderId.length > 200) return null;
  if (why !== 'update' && why !== 'put-back') return null;
  if (!isVersion(from) || !isVersion(to)) return null;
  if (versionFile !== null) {
    if (typeof versionFile !== 'string') return null;
    if (versionFile.length > MAX_SWAP_LIST_BYTES) return null;
    // Only ever the version file of the version the swap makes.
    let parsed: unknown;
    try {
      parsed = JSON.parse(versionFile);
    } catch {
      return null;
    }
    if (!isObject(parsed) || parsed.version !== to) return null;
  }
  return { v, folderId, why, from, to, versionFile };
}

/** What is at each of the three places a swap uses. */
export interface SwapSeen {
  support: boolean;
  staged: boolean;
  aside: boolean;
}

/** What to do next with a swap, from its list and what is there. */
export type SwapNext =
  /** Nothing is under way and nothing was left behind. */
  | 'nothing'
  /** No list: an update stopped before its swap began, or after it was
   *  over, left a hidden folder behind, and `support` is as it should be.
   *  What was left is cleared away. */
  | 'clear'
  /** The list is written and nothing has moved yet: move `support`
   *  aside. */
  | 'move-aside'
  /** `support` is aside: move the new one in. */
  | 'move-in'
  /** The new `support` is in: write its version file, take the list away,
   *  then the old one. */
  | 'write-version'
  /** What is there can't have come from a swap of ours (something was
   *  moved or deleted by hand): nothing is touched, and nothing is written
   *  to the folder until the person says what to do. */
  | 'stuck';

/**
 * What to do next with a swap. Each step of a swap leaves exactly one of
 * these pictures, so a stop at any moment is finished from where it was:
 * the list, then `support` aside, then the new one in, then the version
 * file, then the list away, then the old one away.
 */
export function nextSwapStep(list: SwapList | null, seen: SwapSeen): SwapNext {
  if (!list) {
    if (!seen.support) return seen.staged || seen.aside ? 'stuck' : 'nothing';
    return seen.staged || seen.aside ? 'clear' : 'nothing';
  }
  const { support, staged, aside } = seen;
  if (support && staged && !aside) return 'move-aside';
  if (!support && staged && aside) return 'move-in';
  if (support && !staged && aside) return 'write-version';
  return 'stuck';
}

/** What this Mac notes of a copy of `support` it keeps. */
export interface BeforeAbout {
  v: 1;
  folderId: string;
  /** The support version the copy is of. */
  version: number;
  /** When it was made (ms). */
  at: number;
  /** Made before an update, which Put Back restores; or of what the
   *  folder held just before a copy was put back, kept so nothing is lost
   *  by putting one back. */
  why: 'update' | 'put-back';
}

/** A copy's note read as untrusted; null where it isn't one. */
export function readBeforeAbout(value: unknown): BeforeAbout | null {
  if (!isObject(value)) return null;
  const { v, folderId, version, at, why } = value;
  if (v !== 1) return null;
  if (typeof folderId !== 'string' || folderId.length === 0) return null;
  if (folderId.length > 200) return null;
  if (!isVersion(version)) return null;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    return null;
  }
  if (why !== 'update' && why !== 'put-back') return null;
  return { v, folderId, version, at, why };
}

/** A copy as this Mac found it: its folder's name, and its note, or null
 *  where the note is missing or can't be read. */
export interface BeforeFound {
  name: string;
  about: BeforeAbout | null;
}

/**
 * The copies to delete now: those made more than 30 days ago, and those
 * whose note is missing or damaged, which are of no use. A copy dated in
 * the future, as after the clock was changed, is kept for 30 days from
 * now: it is never taken as older than it can be.
 */
export function beforeToDrop(
  found: readonly BeforeFound[],
  now: number,
): string[] {
  return found
    .filter(({ about }) => about === null || now - about.at > BEFORE_KEPT_MS)
    .map(({ name }) => name);
}

/** The copy Put Back restores for folder `folderId`: the latest made
 *  before an update and still kept, or null. */
export function latestBefore(
  found: readonly BeforeFound[],
  folderId: string,
  now: number,
): BeforeFound | null {
  let best: BeforeFound | null = null;
  for (const each of found) {
    const about = each.about;
    if (!about || about.folderId !== folderId || about.why !== 'update') {
      continue;
    }
    if (now - about.at > BEFORE_KEPT_MS) continue;
    if (!best || about.at > (best.about as BeforeAbout).at) best = each;
  }
  return best;
}

/** Where an update stands, when one is under way or didn't finish:
 *  - `running`: it is being made; nothing else is written meanwhile.
 *  - `failed`: it couldn't be made; the folder is as it was, nothing is
 *    written to it, and Try Again makes it again.
 *  - `mac-full`: this Mac's own disk filled as the copy from before was
 *    kept on it; the folder is as it was, and it waits for Try Again or the
 *    next start.
 *  - `password`: it has to open what is locked, so it waits for the
 *    folder's password on this Mac.
 *  - `put-back`: the copy from before it was put back in Settings, so this
 *    Offlane doesn't update the folder again until Try Again.
 *  - `waiting`: it was given up because Offlane stopped first; nothing went
 *    wrong, and the next start makes it. */
export const MIGRATION_STATES = [
  'running',
  'failed',
  'mac-full',
  'password',
  'put-back',
  'waiting',
] as const;

export type MigrationState = (typeof MIGRATION_STATES)[number];

/** What to say of each. Never a path. */
export const MIGRATION_WORDS: Readonly<Record<MigrationState, string>> = {
  running: 'Updating your folder…',
  failed:
    'Your Offlane folder couldn’t be updated, so it’s as it was. Offlane carries on with what’s on this Mac.',
  'mac-full':
    'This Mac’s disk is full, so your Offlane folder couldn’t be updated. It’s as it was. Make room on this Mac, then choose Try Again.',
  password:
    'Type your Offlane folder’s password on this Mac to finish updating it.',
  'put-back':
    'Your Offlane folder is as it was before the update. Offlane carries on with what’s on this Mac.',
  waiting:
    'Your Offlane folder hasn’t been updated yet. It will be the next time Offlane starts.',
};

/** An update, as the folder's state says it. */
export interface FolderMigration {
  state: MigrationState;
  /** The support version the folder is at, and the one it is updated to. */
  from: number;
  to: number;
  /** What to say of `state`. */
  words: string;
}

/** The copy from before an update that Put Back would restore. */
export interface FolderBefore {
  /** When it was made (ms). */
  at: number;
  /** The support version it is of. */
  version: number;
}
