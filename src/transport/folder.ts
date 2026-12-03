// SPDX-License-Identifier: GPL-3.0-or-later
// Where the core's socket lives, the folder around it and the lock beside it.
// The folder is the first line of defence: the socket inside it can be
// reached only by someone who can enter it, so the core uses it only when it
// is a real folder, owned by the person, open to no one else. The lock makes
// sure only one core at a time clears away a socket left behind by a crash.

import { execFile } from 'node:child_process';
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

/**
 * The longest socket path, in bytes. macOS keeps 104 bytes for it, the last
 * of them the terminating zero, and Node silently cuts a longer path short,
 * so a longer one would be bound somewhere other than where clients look.
 */
export const MAX_SOCKET_PATH_BYTES = 103;

export const SOCKET_NAME = 'core.sock';
export const LOCK_NAME = 'core.lock';

/** Why the core won't use its folder, or can't make its socket's path. */
export type FolderFault =
  | 'too-long'
  | 'missing'
  | 'link'
  | 'not-folder'
  | 'owner'
  | 'mode';

const FOLDER_WORDS: Readonly<Record<FolderFault, string>> = {
  'too-long':
    "Offlane's background process can't make its socket: the folder's path is too long.",
  missing: "Offlane's background process couldn't make its folder.",
  link: "Offlane's background process won't use its folder: it is a link.",
  'not-folder':
    "Offlane's background process won't use its folder: something else is in its place.",
  owner:
    "Offlane's background process won't use its folder: it belongs to another user.",
  mode: "Offlane's background process won't use its folder: others can open it.",
};

/**
 * The folder can't be used. The message says why in words for a person and
 * never names the path, which holds the person's user name.
 */
export class RunFolderError extends Error {
  readonly fault: FolderFault;
  constructor(fault: FolderFault) {
    super(FOLDER_WORDS[fault]);
    this.name = 'RunFolderError';
    this.fault = fault;
  }
}

const fits = (file: string) =>
  Buffer.byteLength(file, 'utf8') <= MAX_SOCKET_PATH_BYTES;

/**
 * Where the socket is: `<userData>/run/core.sock` when that fits, which it
 * does for user names up to 46 bytes. Otherwise a folder of the person's own
 * in their temporary folder, which on a Mac is private to them. Every client
 * works this out from the same inputs, so they all look in the same place.
 */
export function socketPath(
  userData: string,
  tmpdir: string,
  uid: number,
): string {
  if (!Number.isSafeInteger(uid) || uid < 0) {
    throw new RangeError('A user id must be a whole number.');
  }
  const usual = path.join(userData, 'run', SOCKET_NAME);
  if (fits(usual)) return usual;
  const fallback = path.join(tmpdir, `offlane-${uid}`, SOCKET_NAME);
  if (fits(fallback)) return fallback;
  throw new RunFolderError('too-long');
}

/**
 * Judges a folder by what `lstat` said of it. Pure, so each refusal is
 * tested without making folders another user owns. Only the exact mode 0700
 * passes: no group or other bits, and none of the special ones either.
 */
export function judgeRunFolder(
  stat: { isSymbolicLink(): boolean; isDirectory(): boolean } & {
    uid: number;
    mode: number;
  },
  uid: number,
): FolderFault | null {
  if (stat.isSymbolicLink()) return 'link';
  if (!stat.isDirectory()) return 'not-folder';
  if (stat.uid !== uid) return 'owner';
  if ((stat.mode & 0o7777) !== 0o700) return 'mode';
  return null;
}

const codeOf = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code;

/**
 * Makes the socket's folder if it isn't there, then checks it, whether just
 * made or found: a folder (not a link to one), owned by `uid`, mode 0700.
 * Anything else is refused rather than repaired, because a folder the core
 * didn't make the way it makes them may have been put there to catch its
 * clients. `onMade` runs once, when the folder is first made, so the run
 * folder is kept out of backups; its failure doesn't stop the core.
 */
export async function prepareRunFolder(
  dir: string,
  options: { uid: number; onMade?: (dir: string) => Promise<void> },
): Promise<{ made: boolean }> {
  let made = false;
  try {
    // Not recursive: the folder above is the core's own data folder or the
    // person's temporary folder, and both exist already.
    await mkdir(dir, { mode: 0o700 });
    made = true;
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw new RunFolderError('missing');
  }
  if (made) {
    // The process's umask may have taken bits from the mode asked for.
    await chmod(dir, 0o700);
    const onMade = options.onMade;
    // Not waited for: keeping the folder out of backups is a courtesy (the
    // socket and the lock in it mean nothing after a restore), and asking
    // Time Machine can take more than ten seconds, which on a first start
    // would leave the app waiting longer than it waits for the core.
    void Promise.resolve()
      .then(() => onMade?.(dir))
      .catch(() => {
        // The core runs fine without the exclusion.
      });
  }
  let stat;
  try {
    stat = await lstat(dir);
  } catch {
    throw new RunFolderError('missing');
  }
  const fault = judgeRunFolder(stat, options.uid);
  if (fault) throw new RunFolderError(fault);
  return { made };
}

type Exec = (
  file: string,
  args: readonly string[],
  done: (error: Error | null) => void,
) => void;

/**
 * Keeps a folder out of Time Machine, without asking for an administrator's
 * password: the exclusion is an attribute on the folder itself. The path is
 * an argument, never part of a shell command.
 */
export function excludeFromTimeMachine(
  dir: string,
  exec: Exec = (file, args, done) => {
    execFile(file, args, { timeout: 10_000 }, (error) => done(error));
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    exec('/usr/bin/tmutil', ['addexclusion', dir], (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

/**
 * How long a living holder's lock is believed without its being touched.
 * A running core touches its lock at every check of its socket (each
 * minute), and one starting holds it only for the moments it takes to bind;
 * a lock older than this belongs to a process that is neither, such as an
 * unrelated program that was given a crashed core's process id.
 */
export const LOCK_STALE_MS = 150_000;

/** What a core should do about a lock it found in its way. */
export type LockDecision = 'mine' | 'wait' | 'replace';

/**
 * Decides about a lock another process may hold. Pure, so every case is
 * tested without real processes. `holder` is null when the file doesn't
 * hold a process id, which a lock this code made always does.
 */
export function decideLock(found: {
  holder: number | null;
  self: number;
  alive: boolean;
  ageMs: number;
}): LockDecision {
  if (found.holder === null) return 'replace';
  if (found.holder === found.self) return 'mine';
  if (!found.alive) return 'replace';
  return found.ageMs < LOCK_STALE_MS ? 'wait' : 'replace';
}

/** Whether a process with this id exists, whoever runs it. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return codeOf(error) === 'EPERM';
  }
}

/**
 * The process id in a lock file, or null when it holds none. A link is never
 * followed: whatever it points to is not a lock this code made.
 */
const readHolder = async (file: string): Promise<number | null> => {
  if (!(await lstat(file)).isFile()) return null;
  const text = await readFile(file, 'utf8');
  const match = /^(\d{1,10})\n?$/.exec(text);
  if (!match) return null;
  const pid = Number(match[1]);
  return pid > 0 ? pid : null;
};

export type LockOutcome =
  | { held: true }
  | { held: false; by: number; ageMs: number };

/**
 * Takes the lock beside the socket. It is made whole in one step (written
 * aside, then linked into place, which fails if a lock is there), so another
 * core never sees an empty lock. A lock left by a process that is gone is
 * replaced; one a living core holds is reported, for the caller to wait on.
 */
export async function takeLock(
  file: string,
  options: {
    pid?: number;
    alive?: (pid: number) => boolean;
    now?: () => number;
  } = {},
): Promise<LockOutcome> {
  const self = options.pid ?? process.pid;
  const alive = options.alive ?? processAlive;
  const now = options.now ?? Date.now;
  const fresh = `${file}.${self}.new`;
  await writeFile(fresh, `${self}\n`, { mode: 0o600 });
  try {
    // A few rounds, as each replaced lock may be retaken by another core in
    // the moment between; that core then holds it, and this one waits.
    for (let round = 0; round < 4; round += 1) {
      try {
        await link(fresh, file);
        return { held: true };
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error;
      }
      const found = await inspectLock(file, now);
      if (!found) continue;
      const decision = decideLock({
        holder: found.holder,
        self,
        alive: found.holder !== null && alive(found.holder),
        ageMs: found.ageMs,
      });
      if (decision === 'mine') return { held: true };
      if (decision === 'wait') {
        return { held: false, by: found.holder as number, ageMs: found.ageMs };
      }
      const moved = await moveAside(file, `${file}.${self}.old`, found.holder);
      if (moved !== true) return moved;
    }
    throw new Error('The lock kept changing hands.');
  } finally {
    await unlink(fresh).catch(() => {});
  }
}

const inspectLock = async (
  file: string,
  now: () => number,
): Promise<{ holder: number | null; ageMs: number } | null> => {
  let stat;
  try {
    stat = await lstat(file);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile()) {
    // Not a lock this code made; it is in the core's own private folder, so
    // it is cleared away like a stale lock.
    return { holder: null, ageMs: Infinity };
  }
  const holder = await readHolder(file).catch(() => null);
  return { holder, ageMs: Math.max(0, now() - stat.mtimeMs) };
};

/**
 * Moves a stale lock out of the way, then checks it was the one judged
 * stale. Two cores may judge the same dead lock at once; the first moves it
 * and takes the lock, and the second would then move the first's new lock.
 * Reading what was moved catches that: the second puts it back and reports
 * it held, so only one core ever believes it holds the lock.
 */
const moveAside = async (
  file: string,
  aside: string,
  judged: number | null,
): Promise<true | LockOutcome> => {
  try {
    await rename(file, aside);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return true;
    throw error;
  }
  const moved = await readHolder(aside).catch(() => null);
  if (moved === judged || moved === null) {
    await unlink(aside).catch(() => {});
    return true;
  }
  await link(aside, file).catch(() => {});
  await unlink(aside).catch(() => {});
  return { held: false, by: moved, ageMs: 0 };
};

/** Marks the lock as still held by a running core. */
export async function touchLock(file: string): Promise<void> {
  const at = new Date();
  await utimes(file, at, at);
}

/** Removes the lock, but only while it is still this process's own. */
export async function releaseLock(
  file: string,
  pid: number = process.pid,
): Promise<void> {
  const holder = await readHolder(file).catch(() => null);
  if (holder === pid) await unlink(file).catch(() => {});
}
