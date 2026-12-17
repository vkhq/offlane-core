// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder as a place on the disk: whether a picked folder can be
// it, making its layout, checking what is there, and finding it again after
// it was renamed or moved on the same disk. What to decide is in
// shared/folder; this file only looks at the disk and makes what was
// decided. The folder's path is always passed in: nothing here has a
// default place, so no test can reach a real Offlane folder.
//
// No Electron import, so unit tests load it.
import { randomBytes, randomUUID } from 'node:crypto';
import { constants, realpath as realpathCallback } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  DATA,
  firstFolderFile,
  firstVersionFile,
  FOLDER_NAME,
  folderIdOf,
  README,
  SCRIPTS,
  SUPPORT,
  SUPPORT_FILES,
  SUPPORT_FOLDERS,
} from '../../shared/folder/layout';
import {
  judgePick,
  namesOf,
  type PickFacts,
  type PickPlaces,
  type PickVerdict,
  within,
} from '../../shared/folder/pick';
import {
  type DiskSteps,
  FolderError,
  type FolderFault,
  faultOf,
  readSupportFile,
  realSteps,
  writeSupportFile,
} from './disk';

/** A path as it really is, with the case the disk keeps: the native call
 *  asks the disk, where the other only follows links. */
const realpath = promisify(realpathCallback.native);

const codeOf = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code;

/** Where a folder half made by a stopped core is put together, beside
 *  `support`; hidden, and cleared away at the next try. */
const MAKING = '.offlane-making-';

/** What the Finder leaves in a folder on its own, and a half-made folder's
 *  leftovers: neither makes a folder count as holding something. */
const passedBy = (name: string) =>
  name === '.DS_Store' ||
  name === '.localized' ||
  name === 'Icon\r' ||
  name.startsWith(MAKING);

/** The places a Mac's folders are judged against, from the home folder
 *  and Offlane's own data folder, both real paths. */
export function macPlaces(home: string, userData: string): PickPlaces {
  const library = path.join(home, 'Library');
  return {
    home,
    system: [
      '/System',
      '/Library',
      '/Applications',
      '/usr',
      '/bin',
      '/sbin',
      '/private',
      '/etc',
      '/var',
      '/tmp',
      '/opt',
      '/cores',
      '/dev',
      library,
      path.join(home, '.Trash'),
    ],
    appData: [
      path.join(library, 'Application Support'),
      path.join(library, 'Containers'),
      path.join(library, 'Group Containers'),
      userData,
    ],
    cloud: [
      path.join(library, 'Mobile Documents'),
      path.join(library, 'CloudStorage'),
    ],
    asks: [
      path.join(home, 'Desktop'),
      path.join(home, 'Documents'),
      path.join(home, 'Downloads'),
      path.join(library, 'Mobile Documents'),
    ],
  };
}

/** Whether `dir` holds a `support` folder with a `folder.json`, which only
 *  an Offlane folder has. Nothing is opened, and no link counts. */
export async function isOfflaneFolder(dir: string): Promise<boolean> {
  try {
    const support = await lstat(path.join(dir, SUPPORT));
    if (!support.isDirectory()) return false;
    const file = await lstat(path.join(dir, SUPPORT, SUPPORT_FILES.folder));
    return file.isFile();
  } catch {
    return false;
  }
}

/** Whether a folder above `dir` is an Offlane folder. */
async function insideOfflane(dir: string): Promise<boolean> {
  for (let up = path.dirname(dir); ; up = path.dirname(up)) {
    if (await isOfflaneFolder(up)) return true;
    if (up === path.dirname(up)) return false;
  }
}

/** The names in a folder that make it hold something, read without
 *  keeping more than `max` of them. */
async function namesIn(dir: string, max = 1000): Promise<string[]> {
  const names: string[] = [];
  const handle = await opendir(dir);
  try {
    for await (const entry of handle) {
      if (passedBy(entry.name)) continue;
      names.push(entry.name);
      if (names.length >= max) break;
    }
  } finally {
    await handle.close().catch(() => {});
  }
  return names;
}

const canWrite = async (dir: string) => {
  try {
    await access(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/** What examining a picked folder needs to know of this Mac. */
export interface PickContext {
  places: PickPlaces;
  /** This user's id. */
  uid: number;
  /** Whether this user may write in a folder; the real check by default,
   *  a fake in tests, which run as any user. */
  writable?: (dir: string) => Promise<boolean>;
}

/**
 * Looks at a folder someone picked, and says what can be done with it:
 * make the Offlane folder there, open the one that is there, offer to make
 * one inside it, or refuse it and why. Nothing is made or changed.
 */
export async function examinePick(
  picked: string,
  context: PickContext,
): Promise<PickVerdict> {
  if (typeof picked !== 'string' || !path.isAbsolute(picked)) {
    return { use: 'refused', refusal: 'not-absolute' };
  }
  const writable = context.writable ?? canWrite;
  const given = path.resolve(picked);
  let homeDevice: number | null = null;
  try {
    homeDevice = (await stat(context.places.home)).dev;
  } catch {
    // Judged without telling disks apart.
  }
  const facts: PickFacts = {
    real: given,
    kind: 'missing',
    mine: false,
    writable: false,
    diskTop: false,
    otherDisk: false,
    offlane: false,
    insideOfflane: false,
    entries: [],
  };
  let info;
  try {
    info = await lstat(given);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') {
      return { use: 'refused', refusal: 'unwritable' };
    }
  }
  if (!info || info.isSymbolicLink() || !info.isDirectory()) {
    // Still to be made, or something that isn't a folder: judged by the
    // real place of the folder it is in.
    const parent = path.dirname(given);
    try {
      const parentReal = await realpath(parent);
      const parentInfo = await stat(parentReal);
      facts.real = path.join(parentReal, path.basename(given));
      facts.parentIsFolder = parentInfo.isDirectory();
      facts.mine = parentInfo.uid === context.uid;
      facts.writable = facts.parentIsFolder && (await writable(parentReal));
      facts.otherDisk = homeDevice !== null && parentInfo.dev !== homeDevice;
      facts.insideOfflane =
        (await isOfflaneFolder(parentReal)) ||
        (await insideOfflane(parentReal));
    } catch {
      facts.parentIsFolder = false;
    }
    facts.kind = !info ? 'missing' : info.isSymbolicLink() ? 'link' : 'other';
    return judgePick(facts, context.places, FOLDER_NAME);
  }
  try {
    facts.real = await realpath(given);
    const own = await stat(facts.real);
    const parentInfo = await stat(path.dirname(facts.real));
    facts.kind = 'folder';
    facts.mine = own.uid === context.uid;
    facts.writable = await writable(facts.real);
    facts.diskTop =
      facts.real === path.dirname(facts.real) || parentInfo.dev !== own.dev;
    facts.otherDisk = homeDevice !== null && own.dev !== homeDevice;
    facts.offlane = await isOfflaneFolder(facts.real);
    facts.insideOfflane = await insideOfflane(facts.real);
    const entries = await namesIn(facts.real);
    // Only so many names are read, so each name a new folder could be given
    // is also looked for by itself: one past those read is never offered.
    for (let at = 1; at <= 10; at += 1) {
      const name = at === 1 ? FOLDER_NAME : `${FOLDER_NAME} ${at}`;
      if ((await kindAt(path.join(facts.real, name))) !== 'missing') {
        entries.push(name);
      }
    }
    facts.entries = entries;
  } catch {
    return { use: 'refused', refusal: 'unwritable' };
  }
  const verdict = judgePick(facts, context.places, FOLDER_NAME);
  if (verdict.use === 'inside') {
    const there = path.join(facts.real, FOLDER_NAME);
    if (await isOfflaneFolder(there)) return { ...verdict, found: there };
  }
  return verdict;
}

/** What making a folder needs. */
export interface MakeOptions {
  /** The version of Offlane making it, as `version.json` records. */
  writtenBy: string;
  now?: () => number;
  /** The new folder's id; random unless a test gives one. */
  id?: string;
  steps?: DiskSteps;
}

/** Writes a new file in a folder that was just made. */
async function writeNew(
  file: string,
  text: string,
  steps: DiskSteps,
): Promise<void> {
  const handle = await open(
    file,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await steps.writeAll(handle, Buffer.from(text, 'utf8'));
  } finally {
    await handle.close().catch(() => {});
  }
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Makes the Offlane folder's layout at `root`, which must be an empty
 * folder or not there yet (the folder above it must be). The place is
 * judged first, with `examinePick`; this only refuses what it must to keep
 * its own promise, that nothing there is lost. Nothing that is
 * there is ever taken over: a `data` or `support` of someone's own, or any
 * other file, refuses it.
 *
 * `support` is put together beside its place and moved into it in one
 * step, with `folder.json` in it, so a folder is an Offlane folder whole or
 * not at all: stopped half-way, what is left is hidden, isn't taken for an
 * Offlane folder, and is cleared away at the next try. `data` is made
 * after, and is made again by `repairFolder` if a stop came between.
 */
export async function makeFolder(
  root: string,
  options: MakeOptions,
): Promise<{ id: string }> {
  const steps = options.steps ?? realSteps;
  const id = options.id ?? randomUUID();
  const now = options.now ?? Date.now;
  // A folder made here and then not made into an Offlane folder is taken
  // away again, so a failed try leaves nothing the person didn't have.
  let madeRoot = false;
  const undo = async () => {
    if (madeRoot) await rmdir(root).catch(() => {});
  };
  try {
    try {
      // Open to this user only: the folder holds what they make.
      await mkdir(root, { mode: 0o700 });
      madeRoot = true;
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error;
    }
    const info = await lstat(root);
    if (info.isSymbolicLink()) throw new FolderError('link');
    if (!info.isDirectory()) throw new FolderError('not-folder');
    const all = await readdir(root);
    if (all.some((name) => !passedBy(name))) {
      throw new FolderError('not-empty');
    }
    for (const name of all.filter((entry) => entry.startsWith(MAKING))) {
      await rm(path.join(root, name), { recursive: true, force: true });
    }
  } catch (error) {
    await undo();
    throw error instanceof FolderError
      ? error
      : new FolderError(faultOf(error), { cause: error });
  }
  const making = path.join(root, `${MAKING}${randomBytes(6).toString('hex')}`);
  try {
    // Open to this user only: what is in `support` is no one else's.
    await mkdir(making, { mode: 0o700 });
    await writeNew(path.join(making, SUPPORT_FILES.readme), README, steps);
    await writeNew(
      path.join(making, SUPPORT_FILES.version),
      json(firstVersionFile(options.writtenBy)),
      steps,
    );
    await mkdir(path.join(making, SCRIPTS), { mode: 0o700 });
    // Last, as it is what makes this an Offlane folder.
    await writeNew(
      path.join(making, SUPPORT_FILES.folder),
      json(firstFolderFile(id, now())),
      steps,
    );
    // A rename onto an empty folder would succeed, so `support` must not
    // be there at all, as checked above; this catches one that appeared
    // in the meantime.
    if ((await kindAt(path.join(root, SUPPORT))) !== 'missing') {
      throw new FolderError('not-empty');
    }
    await steps.rename(making, path.join(root, SUPPORT));
  } catch (error) {
    await rm(making, { recursive: true, force: true }).catch(() => {});
    await undo();
    throw error instanceof FolderError
      ? error
      : new FolderError(faultOf(error), { cause: error });
  }
  await makeData(root);
  return { id };
}

/** Makes `data` if it isn't there; something else in its place is
 *  refused, never replaced. */
async function makeData(root: string): Promise<void> {
  const data = path.join(root, DATA);
  try {
    // Open to this user only, as their results are theirs.
    await mkdir(data, { mode: 0o700 });
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') {
      throw new FolderError(faultOf(error), { cause: error });
    }
    const info = await lstat(data);
    if (info.isSymbolicLink()) throw new FolderError('link');
    if (!info.isDirectory()) throw new FolderError('not-folder');
  }
}

/** Something in a folder that isn't as Offlane laid it out. */
export interface FolderProblem {
  /** Where, from the Offlane folder, with `/`. */
  at: string;
  fault: 'missing' | 'link' | 'not-folder' | 'not-file' | 'unreadable';
}

/** What checking a folder found. */
export type FolderCheck =
  /** Not there: a disk unplugged, or the folder moved or deleted. */
  | { state: 'away' }
  /** macOS, or the folder's permissions, said no. */
  | { state: 'refused' }
  /** There, but no Offlane folder: no `support`, or no `folder.json`. */
  | { state: 'not-offlane' }
  /** An Offlane folder whose own file, or its `support`, can't be used:
   *  a link, cut short, changed. */
  | { state: 'damaged'; fault: FolderFault | 'no-id' }
  | {
      state: 'ready';
      id: string;
      /** `version.json` as read, still to be judged; null when it is
       *  missing or can't be read, which `problems` says. */
      version: unknown;
      problems: FolderProblem[];
    };

/** What a file or folder in the layout is, without following a link. */
async function kindAt(
  file: string,
): Promise<'missing' | 'link' | 'folder' | 'file' | 'other'> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return 'link';
    if (info.isDirectory()) return 'folder';
    return info.isFile() ? 'file' : 'other';
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return 'missing';
    throw error;
  }
}

/** Reads a JSON file in `support`, as untrusted; null when it can't be. */
async function readJson(
  root: string,
  relative: string,
): Promise<{ value: unknown } | { fault: FolderFault | 'unparsed' } | null> {
  let bytes;
  try {
    bytes = await readSupportFile(root, relative, 64 * 1024);
  } catch (error) {
    return { fault: faultOf(error) };
  }
  if (bytes === null) return null;
  try {
    return { value: JSON.parse(bytes.toString('utf8')) as unknown };
  } catch {
    return { fault: 'unparsed' };
  }
}

/**
 * Checks the folder at `root` against the layout. Reads only the folder's
 * own two small files, and looks at what is at each place this version
 * knows; anything else is left alone, as a later Offlane may have put it
 * there. Never changes anything.
 */
export async function checkFolder(root: string): Promise<FolderCheck> {
  let top;
  try {
    top = await kindAt(root);
  } catch (error) {
    const fault = faultOf(error);
    return fault === 'refused' ? { state: 'refused' } : { state: 'away' };
  }
  if (top === 'missing') return { state: 'away' };
  if (top === 'link') return { state: 'damaged', fault: 'link' };
  if (top !== 'folder') return { state: 'damaged', fault: 'not-folder' };
  try {
    const support = await kindAt(path.join(root, SUPPORT));
    if (support === 'missing') return { state: 'not-offlane' };
    if (support === 'link') return { state: 'damaged', fault: 'link' };
    if (support !== 'folder') return { state: 'not-offlane' };
  } catch (error) {
    const fault = faultOf(error);
    return fault === 'refused' ? { state: 'refused' } : { state: 'away' };
  }
  const own = await readJson(root, `${SUPPORT}/${SUPPORT_FILES.folder}`);
  if (own === null) return { state: 'not-offlane' };
  if ('fault' in own) {
    if (own.fault === 'away' || own.fault === 'refused') {
      return { state: own.fault };
    }
    return {
      state: 'damaged',
      fault: own.fault === 'unparsed' ? 'failed' : own.fault,
    };
  }
  const id = folderIdOf(own.value);
  if (!id) return { state: 'damaged', fault: 'no-id' };

  const problems: FolderProblem[] = [];
  const version = await readJson(root, `${SUPPORT}/${SUPPORT_FILES.version}`);
  const versionAt = `${SUPPORT}/${SUPPORT_FILES.version}`;
  if (version === null) problems.push({ at: versionAt, fault: 'missing' });
  else if ('fault' in version) {
    problems.push({
      at: versionAt,
      fault:
        version.fault === 'link' || version.fault === 'not-file'
          ? version.fault
          : 'unreadable',
    });
  }
  const expect = async (relative: string, want: 'folder' | 'file') => {
    let found;
    try {
      found = await kindAt(path.join(root, ...relative.split('/')));
    } catch {
      problems.push({ at: relative, fault: 'unreadable' });
      return;
    }
    if (found === want) return;
    if (found === 'missing') {
      // Only `data` and the README must be there; the rest are made when
      // something is first saved in them.
      if (relative === DATA || relative.endsWith(SUPPORT_FILES.readme)) {
        problems.push({ at: relative, fault: 'missing' });
      }
      return;
    }
    problems.push({
      at: relative,
      fault:
        found === 'link'
          ? 'link'
          : want === 'folder'
            ? 'not-folder'
            : 'not-file',
    });
  };
  await expect(DATA, 'folder');
  for (const file of Object.values(SUPPORT_FILES)) {
    if (file === SUPPORT_FILES.version || file === SUPPORT_FILES.folder) {
      continue;
    }
    await expect(`${SUPPORT}/${file}`, 'file');
  }
  for (const folder of SUPPORT_FOLDERS) {
    await expect(`${SUPPORT}/${folder}`, 'folder');
  }
  return {
    state: 'ready',
    id,
    version: version && 'value' in version ? version.value : null,
    problems,
  };
}

/**
 * Puts back what an Offlane folder must have and lost: `data`, and the
 * README. Nothing else is written, and nothing in the way (a link, a file
 * where a folder should be) is moved or replaced. Gives what was made.
 */
export async function repairFolder(
  root: string,
  check: FolderCheck,
): Promise<string[]> {
  if (check.state !== 'ready') return [];
  const made: string[] = [];
  for (const problem of check.problems) {
    if (problem.fault !== 'missing') continue;
    if (problem.at === DATA) {
      await makeData(root);
      made.push(DATA);
    } else if (problem.at === `${SUPPORT}/${SUPPORT_FILES.readme}`) {
      await writeSupportFile(root, problem.at, Buffer.from(README, 'utf8'));
      made.push(problem.at);
    }
  }
  return made;
}

/** What this Mac keeps of its Offlane folder, to know it again after it
 *  was renamed or moved: its id, and where it is on its disk. */
export interface FolderMark {
  path: string;
  id: string;
  /** The disk's and the folder's numbers on it, as text: they can pass
   *  what a JavaScript number holds exactly. */
  device: string;
  inode: string;
}

/** The mark of a folder that was just checked and found ready. */
export async function markFolder(
  root: string,
  id: string,
): Promise<FolderMark> {
  const real = await realpath(root);
  const info = await lstat(real, { bigint: true });
  return {
    path: real,
    id,
    device: info.dev.toString(),
    inode: info.ino.toString(),
  };
}

/** Whether `dir` is the marked folder: the same folder on the same disk,
 *  not a link, and with the same id inside. */
export async function isMarked(
  dir: string,
  mark: FolderMark,
): Promise<boolean> {
  try {
    const info = await lstat(dir, { bigint: true });
    if (!info.isDirectory()) return false;
    if (info.dev.toString() !== mark.device) return false;
    if (info.ino.toString() !== mark.inode) return false;
    const own = await readJson(dir, `${SUPPORT}/${SUPPORT_FILES.folder}`);
    return own !== null && 'value' in own && folderIdOf(own.value) === mark.id;
  } catch {
    return false;
  }
}

/** What finding a folder needs. */
export interface FindOptions {
  /** Folders not looked through unless the folder was in one, as macOS
   *  would ask the person before they are read (Documents, Desktop) or
   *  they are the system's own. */
  skip: readonly string[];
  /** Where the disk's own index of folders by number says the folder is
   *  now, or null. On a Mac, `/.vol` gives this; elsewhere there is none. */
  byNumber?: (device: string, inode: string) => Promise<string | null>;
  /** The most folders looked at. */
  limit?: number;
}

/** On a Mac, the path a folder's numbers lead to now, or null. */
export async function volumePath(
  device: string,
  inode: string,
): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  if (!/^\d+$/.test(device) || !/^\d+$/.test(inode)) return null;
  try {
    return await realpath(`/.vol/${device}/${inode}`);
  } catch {
    return null;
  }
}

/**
 * Finds the marked folder: where it was, or where it was renamed or moved
 * to on the same disk. The id inside confirms it, so another folder that
 * came to have its number (after it was deleted) is never taken for it.
 * Looks first where the disk says that folder is now, then through the
 * folders near where it was, three deep, on the same disk only, passing by
 * links, hidden folders and those in `skip`. Gives its real path, or null.
 */
export async function findFolder(
  mark: FolderMark,
  options: FindOptions,
): Promise<string | null> {
  if (await isMarked(mark.path, mark)) return mark.path;
  const skip = options.skip.filter((dir) => !within(mark.path, dir));
  // Where the disk says the folder is now is held to the same places as the
  // search below. A folder moved to the Trash was thrown away, not moved,
  // and one moved into a skipped folder can't be read without macOS asking.
  const was = new Set(namesOf(mark.path) ?? []);
  const outOfReach = (dir: string) =>
    skip.some((place) => within(dir, place)) ||
    (namesOf(dir) ?? []).some((name) => name.startsWith('.') && !was.has(name));
  const byNumber = options.byNumber ?? volumePath;
  const there = await byNumber(mark.device, mark.inode).catch(() => null);
  if (there && !outOfReach(there) && (await isMarked(there, mark)))
    return there;
  let near = path.dirname(mark.path);
  while ((await kindAt(near).catch(() => 'missing')) !== 'folder') {
    if (near === path.dirname(near)) return null;
    near = path.dirname(near);
  }
  const starts = [near];
  if (path.dirname(near) !== near) starts.push(path.dirname(near));
  let left = options.limit ?? 5000;
  const seen = new Set<string>();
  for (const start of starts) {
    let level = [start];
    for (let depth = 0; depth < 3 && level.length > 0; depth += 1) {
      const next: string[] = [];
      for (const dir of level) {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const inner = path.join(dir, entry.name);
          if (seen.has(inner)) continue;
          seen.add(inner);
          if (skip.some((place) => within(inner, place))) continue;
          if ((left -= 1) < 0) return null;
          let info;
          try {
            info = await lstat(inner, { bigint: true });
          } catch {
            continue;
          }
          // Another disk mounted here is never looked through: a folder is
          // only ever renamed or moved on its own disk without a copy.
          if (info.dev.toString() !== mark.device) continue;
          if (
            info.ino.toString() === mark.inode &&
            (await isMarked(inner, mark))
          ) {
            return await realpath(inner).catch(() => inner);
          }
          next.push(inner);
        }
      }
      level = next;
    }
  }
  return null;
}
