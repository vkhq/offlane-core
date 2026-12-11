// SPDX-License-Identifier: GPL-3.0-or-later
// What the file index makes of the changes macOS tells it of (FSEvents),
// and whether it must look through its folders as it starts. macOS numbers
// every change on the Mac; the index notes the number of the last change it
// has written, with the identity of the volume each folder is on, and
// carries on from there the next time, hearing again of all that changed
// while it was stopped, so that it needn't look through everything.
//
// These are its decisions, as pure functions; the index itself is kept in
// its own process (src/launcher/fileIndex/). No Electron, Node or React
// imports.

/** How often it looks through everything, for a change it wasn't told of:
 *  macOS can lose some, and says so, but not always. */
export const LOOK_EVERY_MS = 7 * 24 * 3_600_000;

/** The most folders looked through again one by one after macOS said too
 *  much changed in each: past that, everything is looked through. */
export const MAX_FOLDER_LOOKS = 100;

/** What macOS sets on a change, as `FSEventStreamEventFlags`. */
export const EVENT = {
  /** Too much changed in a folder to say what: look through it again. */
  mustScanSubDirs: 0x1,
  /** Changes were dropped, by Offlane's side or the system's. */
  userDropped: 0x2,
  kernelDropped: 0x4,
  /** The numbering started again from zero. */
  idsWrapped: 0x8,
  /** All that changed while it was stopped has been told. */
  historyDone: 0x10,
  /** A folder looked in was itself moved, deleted or made. */
  rootChanged: 0x20,
  /** A volume was mounted or unmounted beneath a folder looked in. */
  mount: 0x40,
  unmount: 0x80,
} as const;

/** What the index does about one change. */
export type EventMeaning =
  /** Looks at that path again. */
  | 'path'
  /** Looks through that folder, and all in it, again. */
  | 'folder'
  /** Looks through everything again. */
  | 'everything'
  /** Nothing: it names no file. */
  | 'none';

/**
 * What a change with these flags asks of the index. Dropped changes, a
 * numbering started again, or a folder looked in that moved, can't be
 * followed one by one: everything is looked through. A volume coming or
 * going changes nothing listed by itself: what is on it is looked at when
 * its own changes are heard of, and a volume unmounted isn't taken for
 * files deleted.
 */
export function meaningOf(flags: number): EventMeaning {
  if (!Number.isInteger(flags) || flags < 0) return 'none';
  if (
    flags &
    (EVENT.userDropped |
      EVENT.kernelDropped |
      EVENT.idsWrapped |
      EVENT.rootChanged)
  ) {
    return 'everything';
  }
  if (flags & EVENT.mustScanSubDirs) return 'folder';
  if (flags & (EVENT.historyDone | EVENT.mount | EVENT.unmount)) return 'none';
  return 'path';
}

/** The largest change number kept: more than a JavaScript number holds
 *  exactly is never trusted. */
const MAX_ID = Number.MAX_SAFE_INTEGER;

/** Whether a value is a change number. */
export const isEventId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 && id <= MAX_ID;

/**
 * Where the index has got to in macOS's changes: the number of the last
 * change written, and, for each folder looked in, the identity of the
 * volume it was on then. Saved in the index, only once what it covers is
 * written.
 */
export interface EventsMark {
  id: number;
  volumes: Record<string, string>;
}

/** The most folders a mark names: the home folder and those added. */
const MAX_VOLUMES = 64;

/** A mark as read back from the index, checked: null for one that isn't
 *  whole, which then means a look through everything. */
export function readEventsMark(text: unknown): EventsMark | null {
  if (typeof text !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const { id, volumes } = value as Record<string, unknown>;
  if (!isEventId(id)) return null;
  if (!volumes || typeof volumes !== 'object' || Array.isArray(volumes)) {
    return null;
  }
  const entries = Object.entries(volumes as Record<string, unknown>);
  if (entries.length > MAX_VOLUMES) return null;
  const clean: Record<string, string> = {};
  for (const [folder, volume] of entries) {
    if (!folder.startsWith('/') || typeof volume !== 'string') return null;
    if (volume.length === 0 || volume.length > 64) return null;
    clean[folder] = volume;
  }
  return { id, volumes: clean };
}

/**
 * Whether the index can carry on from `mark`: every folder looked in is
 * on the volume it was on then (not one restored from another Mac, or a
 * disk erased since), and macOS hasn't numbered fewer changes than the
 * mark names, as it would after starting again. `volumes` gives each
 * folder's volume now; null where it can't be told.
 */
export function markHolds(
  mark: EventsMark | null,
  volumes: Readonly<Record<string, string | null>>,
  latest: number | null,
): boolean {
  if (!mark || latest === null || mark.id > latest) return false;
  const folders = Object.keys(volumes);
  if (folders.length === 0) return false;
  return folders.every((folder) => {
    const now = volumes[folder];
    return now !== null && now !== undefined && mark.volumes[folder] === now;
  });
}

/**
 * What the index does as it starts:
 * - 'none': it hears from macOS what changed since `since`, and looks
 *   through nothing;
 * - 'resume': it carries on with the look it had under way, and hears
 *   what changed since `since`, the look's start;
 * - 'afresh': it looks through everything, from the start.
 */
export type StartPlan =
  | { look: 'none' | 'resume'; since: number }
  | { look: 'afresh'; since: null };

export function planStart({
  mark,
  volumes,
  latest,
  looked,
  lookSaved,
  now,
}: {
  mark: EventsMark | null;
  volumes: Readonly<Record<string, string | null>>;
  latest: number | null;
  /** When the last look through everything ended; null if none has. */
  looked: number | null;
  /** Whether a look was under way when it last stopped. */
  lookSaved: boolean;
  now: number;
}): StartPlan {
  if (!mark || !markHolds(mark, volumes, latest)) {
    return { look: 'afresh', since: null };
  }
  if (lookSaved) return { look: 'resume', since: mark.id };
  if (looked === null || !Number.isFinite(looked)) {
    return { look: 'afresh', since: null };
  }
  // A clock set back makes the last look seem to come later: it is then
  // taken as just done, and the week counts from now.
  if (now - looked >= LOOK_EVERY_MS) return { look: 'afresh', since: null };
  return { look: 'none', since: mark.id };
}

/** How long until the weekly look, after one that ended at `looked`. */
export function untilWeeklyLook(looked: number | null, now: number): number {
  if (looked === null || !Number.isFinite(looked)) return 0;
  const left = looked + LOOK_EVERY_MS - now;
  return Math.max(0, Math.min(LOOK_EVERY_MS, left));
}
