// SPDX-License-Identifier: GPL-3.0-or-later
// The messages between the core and the file index's own process, and their
// checks. The process walks the folders, watches them and writes the index;
// the core only reads it, and tells the process what to do. Each side checks
// what it gets, as either may be wrong: the process takes only folders it
// can look in, and the core only a report it can show.
//
// No Electron, Node or React imports, so both processes and the unit tests
// load it.
import {
  type FileIndexProgress,
  type FileIndexState,
  MAX_INDEX_FOLDERS,
} from './fileIndex';

/** The core to the process. */
export type ToIndexProcess =
  /** Open the index in `dir`, making it if there is none, and keep it up
   *  to date: `home` and `folders` are where to look. `fullDisk` is
   *  whether Offlane has Full Disk Access, as the core found it: only then
   *  are the media apps' libraries looked into. `offlane` is the Offlane
   *  folder, when one is chosen: none when it is left out. */
  | {
      type: 'start';
      dir: string;
      home: string;
      folders: string[];
      fullDisk: boolean;
      offlane?: string | null;
    }
  /** The folders to look in, besides the home folder, changed. */
  | { type: 'folders'; folders: string[] }
  /** The Offlane folder was chosen, moved or is no longer used (null). */
  | { type: 'offlane'; folder: string | null }
  /** Look through everything again, with Full Disk Access as the core
   *  found it just now. */
  | { type: 'lookAgain'; fullDisk: boolean }
  /** Note where a look is, close the index and end. */
  | { type: 'stop' }
  /** Stop, delete every file of the index in `dir`, and end. */
  | { type: 'delete'; dir: string }
  /** Still there? */
  | { type: 'ping' };

/** The process to the core. */
export type FromIndexProcess =
  /** The answer to `start`: whether the index could be opened. */
  | { type: 'ready'; ok: boolean }
  /** How it is getting on: at once when its state changes, else at most
   *  every 500 ms. */
  | { type: 'progress'; progress: FileIndexProgress }
  /** Stopped as asked, its place noted; it ends next. */
  | { type: 'stopped' }
  /** Deleted as asked; it ends next. */
  | { type: 'deleted' }
  /** What was asked couldn't be done. */
  | { type: 'error'; message: string }
  /** The answer to `ping`. */
  | { type: 'pong' };

/** The longest path either side takes. */
const LONGEST_PATH = 1024;
/** The longest message the core shows of the process's. */
const LONGEST_MESSAGE = 200;

const STATES: readonly FileIndexState[] = [
  'off',
  'starting',
  'converting',
  'looking',
  'ready',
  'waiting',
  'failed',
];

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** An absolute path written plainly: no empty, `.` or `..` part, no NUL,
 *  no slash at the end but the root's, and of reasonable length. */
export function isPlainPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > LONGEST_PATH) return false;
  if (!value.startsWith('/') || value.includes('\0')) return false;
  if (value === '/') return true;
  return value
    .slice(1)
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..');
}

const isFolders = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= MAX_INDEX_FOLDERS &&
  value.every(isPlainPath);

/** The Offlane folder as either side sends it: a plain path other than
 *  the top of the disk, or null (or nothing) for none. */
const isOfflane = (value: unknown): value is string | null | undefined =>
  value === undefined ||
  value === null ||
  (isPlainPath(value) && value !== '/');

/** A message for the process, from what came over its channel, or null. */
export function checkToIndexProcess(raw: unknown): ToIndexProcess | null {
  const message = record(raw);
  switch (message?.type) {
    case 'start':
      return isPlainPath(message.dir) &&
        isPlainPath(message.home) &&
        isFolders(message.folders) &&
        isOfflane(message.offlane)
        ? {
            type: 'start',
            dir: message.dir,
            home: message.home,
            folders: [...message.folders],
            // Anything but a plain yes is no: the media libraries are then
            // never looked into, so macOS asks nothing.
            fullDisk: message.fullDisk === true,
            ...(typeof message.offlane === 'string' && {
              offlane: message.offlane,
            }),
          }
        : null;
    case 'offlane':
      return message.folder !== undefined && isOfflane(message.folder)
        ? { type: 'offlane', folder: message.folder ?? null }
        : null;
    case 'folders':
      return isFolders(message.folders)
        ? { type: 'folders', folders: [...message.folders] }
        : null;
    case 'delete':
      return isPlainPath(message.dir)
        ? { type: 'delete', dir: message.dir }
        : null;
    case 'lookAgain':
      return { type: 'lookAgain', fullDisk: message.fullDisk === true };
    case 'stop':
    case 'ping':
      return { type: message.type };
    default:
      return null;
  }
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** A report of how the index is getting on, from the process, or null. */
export function checkProgress(raw: unknown): FileIndexProgress | null {
  const progress = record(raw);
  if (!progress) return null;
  const { state, files, bytes, unreadable, firstLook, answers, message } =
    progress;
  if (!STATES.includes(state as FileIndexState)) return null;
  if (!isCount(files) || !isCount(bytes) || !isCount(unreadable)) return null;
  if (typeof firstLook !== 'boolean') return null;
  if (answers !== 'current' && answers !== 'older' && answers !== null) {
    return null;
  }
  if (
    message !== undefined &&
    (typeof message !== 'string' || message.length > LONGEST_MESSAGE)
  ) {
    return null;
  }
  return {
    state: state as FileIndexState,
    files,
    bytes,
    unreadable,
    firstLook,
    answers,
    // Only a failure says why.
    ...(state === 'failed' && typeof message === 'string' && { message }),
  };
}

/** A message for the core, from what came over the process's channel, or
 *  null. */
export function checkFromIndexProcess(raw: unknown): FromIndexProcess | null {
  const message = record(raw);
  switch (message?.type) {
    case 'ready':
      return typeof message.ok === 'boolean'
        ? { type: 'ready', ok: message.ok }
        : null;
    case 'progress': {
      const progress = checkProgress(message.progress);
      return progress ? { type: 'progress', progress } : null;
    }
    case 'error':
      return typeof message.message === 'string' &&
        message.message.length <= LONGEST_MESSAGE
        ? { type: 'error', message: message.message }
        : null;
    case 'stopped':
    case 'deleted':
    case 'pong':
      return { type: message.type };
    default:
      return null;
  }
}
