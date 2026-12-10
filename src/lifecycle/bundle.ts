// SPDX-License-Identifier: GPL-3.0-or-later
// The app beneath a running core. The core runs from the app's own bundle
// and now outlives the app's windows by days, so the person can put a new
// version in its place, or move it to the Trash, while the core still runs
// the old code from memory. Left alone, that core would go on serving an
// older version than the app the person sees, and would start its workers
// from files that are no longer its own.
//
// So the core notes the bundle it started from and looks again every
// minute, when the Mac wakes, whenever a client connects and whenever one is
// turned away. A change is acted on only once it has been seen twice, some
// seconds apart, so a copy still being made is never taken for the new
// version, nor for a bundle that has gone.
//
// What is noted on disk may already be the new version: a core started while
// the bundle was being swapped runs the old code from memory but finds the
// new files once it is ready to look. So the version the process loaded is
// given too, and a bundle on disk that says another counts as replaced from
// the start.
//
// - Replaced: no new job is taken; jobs under way are let finish; after
//   half an hour, downloads and installs are suspended to carry on after
//   the restart, as at any stop; then the core restarts as the person's
//   Restart does (see lifecycle.ts): it stops as at quit and, once it has let
//   go of its socket, starts the binary at the same path, now the new
//   version's, with --core. Clients reconnect to that one. A core launchd
//   started at login starts nothing itself: it ends with the restart code,
//   and launchd starts the new version's (see login.ts).
// - Gone: the core stops as at quit, and nothing starts in its place.
//
// A client newer than the core asks for the same restart (`restart()`).
// Everything here takes what it reads and does as an argument, so its tests
// run under plain Node with a fake clock and a fake bundle; `appBundle` is
// the real one.

import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

import { errorCodes, type CoreError } from '../../shared/core/errors';
import type { CoreElectron } from '../electron/types';

// --- What a bundle is ------------------------------------------------------

/** What tells one copy of the app from another: its archive's file, by
 *  device, inode, size and time written, and the version it says it is. */
export interface BundleIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  /** As the bundle's Info.plist gives it (CFBundleShortVersionString);
   *  null where it can't be read. */
  version: string | null;
  /** The bundle's build (CFBundleVersion), which every release changes;
   *  null where it can't be read. */
  build: string | null;
}

/** One look at the bundle: there (with what it is), gone, or not known
 *  this time (a disk that didn't answer), which changes nothing. */
export type BundleLook =
  | { kind: 'here'; id: BundleIdentity }
  | { kind: 'gone' }
  | { kind: 'unsure' };

/** Whether two identities are the same copy of the app. */
export function sameBundle(a: BundleIdentity, b: BundleIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.version === b.version &&
    a.build === b.build
  );
}

/** Whether two looks saw the same thing. */
export function sameLook(a: BundleLook, b: BundleLook): boolean {
  if (a.kind === 'here' && b.kind === 'here') return sameBundle(a.id, b.id);
  return a.kind === b.kind;
}

/**
 * What one look at the bundle means against the copy the core started from.
 * `running` is the version the process loaded, where known: a bundle that
 * says another version has been replaced, even if it is the one first noted.
 */
export function compareBundle(
  noted: BundleIdentity,
  look: BundleLook,
  running: string | null = null,
): 'same' | 'replaced' | 'gone' | 'unsure' {
  if (look.kind === 'unsure') return 'unsure';
  if (look.kind === 'gone') return 'gone';
  if (!sameBundle(noted, look.id)) return 'replaced';
  if (running && look.id.version && look.id.version !== running) {
    return 'replaced';
  }
  return 'same';
}

/** Whether `text` reads as a version or a build number, and nothing else. */
export const isVersion = (text: string): boolean =>
  text.length > 0 && text.length <= 64 && /^[0-9A-Za-z.+-]+$/.test(text);

/** The string an Info.plist gives for `key`, from its text, if it looks like
 *  a version. */
function plistString(text: string, key: string): string | null {
  const found = new RegExp(
    `<key>${key}</key>\\s*<string>([^<]{1,64})</string>`,
  ).exec(text);
  const value = found?.[1].trim();
  return value && isVersion(value) ? value : null;
}

/** The version an Info.plist gives, from its text; null if it gives none
 *  that looks like one. */
export function plistVersion(text: string): string | null {
  return plistString(text, 'CFBundleShortVersionString');
}

/** The build an Info.plist gives (CFBundleVersion), from its text; null if
 *  it gives none that looks like one. */
export function plistBuild(text: string): string | null {
  return plistString(text, 'CFBundleVersion');
}

/** Errors that mean a file isn't there, rather than that the disk failed. */
const MISSING = new Set(['ENOENT', 'ENOTDIR']);

const codeOf = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;

/** An Info.plist is a few kilobytes; no more than this of one is read. */
const PLIST_BYTES = 256 * 1024;

/** The first `bytes` of `file`, as text. */
function readStart(file: string, bytes: number): string {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * The packaged app the core runs from, found from its Resources folder and
 * its binary: `look()` reads them now. The archive or the binary missing
 * means the bundle has gone; a binary that can't be run counts as missing,
 * since nothing could be started from it.
 */
export function appBundle(paths: { resourcesPath: string; execPath: string }): {
  look(): BundleLook;
} {
  const archive = path.join(paths.resourcesPath, 'app.asar');
  const plist = path.join(paths.resourcesPath, '..', 'Info.plist');
  return {
    look() {
      try {
        const binary = statSync(paths.execPath);
        if (!binary.isFile() || (binary.mode & 0o111) === 0) {
          return { kind: 'gone' };
        }
        const stats = statSync(archive);
        if (!stats.isFile()) return { kind: 'gone' };
        let version: string | null = null;
        let build: string | null = null;
        try {
          const text = readStart(plist, PLIST_BYTES);
          version = plistVersion(text);
          build = plistBuild(text);
        } catch {
          // A bundle without a readable Info.plist is told apart by its
          // archive alone.
        }
        return {
          kind: 'here',
          id: {
            dev: stats.dev,
            ino: stats.ino,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            version,
            build,
          },
        };
      } catch (error) {
        const code = codeOf(error);
        return code && MISSING.has(code)
          ? { kind: 'gone' }
          : { kind: 'unsure' };
      }
    },
  };
}

// --- Never in a loop ---------------------------------------------------------

/** The note a core leaves, in its own folder, of the version it is starting
 *  again for. */
export const UPDATE_NOTE = 'updated';

/** Leaves the note that the core is starting again for `version`. */
export function noteUpdate(dir: string, version: string): void {
  if (!isVersion(version)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(
    path.join(dir, UPDATE_NOTE),
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, version);
  } finally {
    closeSync(fd);
  }
}

/** The version the last core started again for, or null; the note is taken
 *  away either way, so it counts once. */
export function takeUpdateNote(dir: string): string | null {
  const file = path.join(dir, UPDATE_NOTE);
  let text = '';
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(64);
      text = buffer.subarray(0, readSync(fd, buffer, 0, 64, 0)).toString();
    } finally {
      closeSync(fd);
    }
  } catch {
    // None, or a link: nothing to believe.
  }
  try {
    rmSync(file, { force: true });
  } catch {
    // A folder in its place, say: it can't be a note, and is left alone.
  }
  return isVersion(text) ? text : null;
}

/**
 * The version a core runs, as its bundle is to be compared with: the one the
 * process loaded, unless the core before it already started again for the
 * version now on disk and this one still says another. Then the two are
 * written differently by design rather than stale, and starting again once
 * more would only start a loop, so only a change of the bundle itself counts.
 */
export function runningVersion(
  loaded: string | null,
  onDisk: string | null,
  startedAgainFor: string | null,
): string | null {
  if (!loaded || !isVersion(loaded)) return null;
  if (onDisk && onDisk !== loaded && startedAgainFor === onDisk) return null;
  return loaded;
}

// --- While a restart waits -------------------------------------------------

/** What a client is told when it asks for new work while the core waits
 *  to restart onto a new version. */
export const UPDATING: CoreError = {
  code: errorCodes.failed,
  message: 'Offlane is updating. Try again in a moment.',
};

/** The methods that start work which outlives the call: they are refused
 *  while a restart waits for the work under way to end. */
export const NEW_WORK: ReadonlySet<string> = new Set([
  'tools.run',
  'dl.enqueue',
  'toolkits.install',
  'engines.download',
  'engines.update',
  'mac.installSpeech',
  'recordings.begin',
]);

/** The refusal for `method` while new work is held, or null. */
export function heldWork(method: string): CoreError | null {
  return NEW_WORK.has(method) ? UPDATING : null;
}

/**
 * `electron` with its worker start refused while `changed()` says the
 * bundle beneath the core is no longer the one it started from: a worker
 * started now would load the new version's files into the old core's work.
 */
export function workersFromOwnBundle(
  electron: CoreElectron,
  changed: () => boolean,
): CoreElectron {
  return {
    ...electron,
    fork: (file, args, options) => {
      if (changed()) throw new Error(UPDATING.message);
      return electron.fork(file, args, options);
    },
  };
}

// --- Watching ---------------------------------------------------------------

/** Work under way, as a restart waits for it: tool runs, which can't carry
 *  on in another process, and downloads and installs, which can. */
export interface WorkUnderWay {
  runs: number;
  resumable: number;
}

/** How often the bundle is looked at with nothing else asking. */
export const LOOK_EVERY_MS = 60_000;
/** How long a change must last, seen again, before it is acted on. */
export const SETTLE_MS = 20_000;
/** How often work under way is counted while a restart waits for it. */
export const COUNT_EVERY_MS = 5_000;
/** How long a restart waits before suspending downloads and installs. */
export const SUSPEND_AFTER_MS = 30 * 60_000;

/** The timers the watcher uses; tests give a fake clock. */
export interface BundleClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export const realClock: BundleClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    // The process never stays alive only for a look at its bundle.
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

export interface BundleWatchDeps {
  /** Looks at the bundle now. */
  look(): BundleLook;
  /** The version the process loaded and runs; null where it isn't known,
   *  so only a change from the first look counts. */
  running?: string | null;
  /** Told the version a restart onto a new one is for, as it is decided. */
  updating?(to: string | null): void;
  /** Work under way now. */
  underWay(): WorkUnderWay;
  /** Refuses new work from now on. */
  holdNewWork(): void;
  /** Suspends downloads and installs to resume at the next start. */
  suspendResumable(): Promise<void>;
  /** Restarts the core onto the bundle now in place: it stops as at quit,
   *  then starts again. False when it couldn't yet (a job began meanwhile),
   *  so the work under way is counted again. */
  restart(): boolean;
  /** Stops the core as at quit, with nothing started after. */
  stop(): void;
  log(text: string): void;
  clock?: BundleClock;
}

export type BundleState = 'watching' | 'waiting' | 'restarting' | 'stopping';

export interface BundleWatch {
  /** Looks again now: a client has connected or been turned away, or the
   *  Mac has woken. */
  check(): void;
  /** Restarts as if the bundle had been replaced: a newer client asked. */
  restart(): void;
  /** Whether the bundle last seen isn't the one the core started from. */
  changed(): boolean;
  state(): BundleState;
  /** Stops looking; the core is stopping anyway. */
  close(): void;
}

/**
 * Watches the bundle the core started from, noted on the first look. With
 * none to note (a development build, or a disk that didn't answer), it
 * never acts on a look, but a restart can still be asked for.
 */
export function watchBundle(deps: BundleWatchDeps): BundleWatch {
  const clock = deps.clock ?? realClock;
  const first = deps.look();
  const noted = first.kind === 'here' ? first.id : null;
  const running = deps.running ?? null;

  let state: BundleState = 'watching';
  let changed = false;
  /** A change seen once, and when, waiting to be seen again. */
  let pending: { look: BundleLook; at: number } | null = null;
  let lookTimer: unknown = null;
  let settleTimer: unknown = null;
  let countTimer: unknown = null;
  let waitingSince = 0;
  let suspended = false;
  let suspending = false;
  let closed = false;

  const clear = (timer: unknown) => {
    if (timer !== null) clock.clearTimeout(timer);
  };
  const clearAll = () => {
    clear(lookTimer);
    clear(settleTimer);
    clear(countTimer);
    lookTimer = settleTimer = countTimer = null;
  };
  const done = () => closed || state === 'restarting' || state === 'stopping';

  const scheduleLook = () => {
    clear(lookTimer);
    lookTimer = done()
      ? null
      : clock.setTimeout(() => {
          lookTimer = null;
          check();
          scheduleLook();
        }, LOOK_EVERY_MS);
  };

  const stop = () => {
    if (done()) return;
    state = 'stopping';
    clearAll();
    deps.stop();
  };

  /** Restarts, unless the core won't yet; gives whether it is restarting. */
  const restartNow = (): boolean => {
    if (done()) return true;
    let began = false;
    try {
      began = deps.restart();
    } catch (error) {
      deps.log(
        `Restarting: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!began) return false;
    state = 'restarting';
    clearAll();
    return true;
  };

  /** Counts work under way while a restart waits, and restarts once there
   *  is none it waits for. */
  const count = () => {
    countTimer = null;
    if (done()) return;
    let work: WorkUnderWay;
    try {
      work = deps.underWay();
    } catch {
      // Not known this time: counted as still under way, so no job is cut
      // off for want of a count.
      work = { runs: 1, resumable: 0 };
    }
    const left = work.runs + (suspended ? 0 : work.resumable);
    if (left === 0) {
      deps.log('Nothing is under way; restarting onto the new version.');
      if (restartNow()) return;
      // Work began after all: counted again in a moment.
    }
    if (
      !suspended &&
      !suspending &&
      clock.now() - waitingSince >= SUSPEND_AFTER_MS
    ) {
      suspending = true;
      deps.log('Suspending downloads and installs to restart sooner.');
      deps
        .suspendResumable()
        .catch((error: unknown) =>
          deps.log(
            `Suspending: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        .finally(() => {
          suspended = true;
          suspending = false;
          // Counted again at once: nothing it waits for may be left.
          clear(countTimer);
          count();
        })
        .catch(() => {});
    }
    countTimer = clock.setTimeout(count, COUNT_EVERY_MS);
  };

  const wait = (why: string) => {
    if (state !== 'watching' || closed) return;
    state = 'waiting';
    waitingSince = clock.now();
    deps.log(why);
    deps.holdNewWork();
    count();
    if (state === 'waiting') {
      deps.log('Waiting for the work under way to end first.');
    }
  };

  const settle = (look: BundleLook) => {
    const seen = noted ? compareBundle(noted, look, running) : 'unsure';
    if (seen === 'gone') {
      deps.log('Offlane was moved or deleted; stopping.');
      stop();
    } else if (seen === 'replaced' && look.kind === 'here') {
      if (state !== 'watching' || closed) return;
      const from = running ?? noted?.version ?? 'unknown';
      const to = look.id.version ?? 'unknown';
      try {
        deps.updating?.(look.id.version);
      } catch {
        // Only a note against starting again in a loop; the restart goes on.
      }
      wait(`Offlane was updated (${from} → ${to}); starting again.`);
    }
  };

  function check() {
    if (done() || !noted) return;
    let look: BundleLook;
    try {
      look = deps.look();
    } catch {
      look = { kind: 'unsure' };
    }
    const seen = compareBundle(noted, look, running);
    if (seen === 'unsure') return;
    changed = seen !== 'same';
    if (seen === 'same') {
      pending = null;
      clear(settleTimer);
      settleTimer = null;
      return;
    }
    const now = clock.now();
    if (pending && sameLook(pending.look, look)) {
      if (now - pending.at >= SETTLE_MS) {
        pending = null;
        clear(settleTimer);
        settleTimer = null;
        settle(look);
      }
      return;
    }
    // Seen for the first time, or still changing: look again once it has
    // had time to settle.
    pending = { look, at: now };
    clear(settleTimer);
    settleTimer = clock.setTimeout(() => {
      settleTimer = null;
      check();
    }, SETTLE_MS);
  }

  scheduleLook();
  // Looked at again at once: a bundle that already says another version than
  // the one running is a change, and starts settling now.
  check();

  return {
    check,
    restart() {
      if (done()) return;
      wait('A newer client asked for a restart; restarting once work ends.');
    },
    changed: () => changed,
    state: () => state,
    close() {
      closed = true;
      clearAll();
    },
  };
}
