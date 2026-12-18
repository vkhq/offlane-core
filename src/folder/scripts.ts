// SPDX-License-Identifier: GPL-3.0-or-later
// Scripts in the Offlane folder. Once a folder is in use, `support/scripts`
// is the folder for script commands, and the folder holds their only copy:
// what is there is what Offlane lists, so there is no working copy of them
// for the folder's owner (./saver.ts) to save. That owner writes only files
// of Offlane's own forms, and never these: scripts are the person's own
// files, which they write, and the only times Offlane puts one there are
// the person's own acts, as before there was a folder (a new script made
// from its template) and moving their scripts in, here.
//
// Scripts in Offlane's own folder of old are moved in once, by themselves;
// a folder the person chose is left where it is, and moving its scripts is
// offered. Each script is first written in its new place, whole, beside
// whatever is there, then the launcher switches to the new folder, and only
// then is it taken out of the old one, so a stop at any moment leaves every
// script in one place or both, and the next start finishes the move. A
// script's approval and what the launcher learnt of it follow it.
//
// A script's id comes from its place (shared/folder/places.ts), not its
// full path, so its alias, hotkey and ranking still work on another Mac
// and after the Offlane folder is moved. The ids it had before, keyed
// hashes of its path and its place in an Offlane folder no longer in use,
// are given their new ones as it is listed. Script commands that used a
// former Offlane folder's scripts folder use the one in use instead, and
// before the folder stops being used its scripts are copied back.
//
// No Electron import: everything is passed in, so tests run under Node.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  link,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';

import { type PlaceRoots, toPlace } from '../../shared/folder/places';
import {
  isMovableName,
  movedNames,
  offlaneRootOfScripts,
  scriptRenames,
  scriptsFolderIn,
  scriptsFolderUse,
} from '../../shared/folder/scripts';
import {
  MAX_SCRIPT_BYTES,
  parseScriptMeta,
  SCRIPT_HEAD_BYTES,
} from '../../shared/launcher/scripts';
import { isOfflaneFolder } from './place';

/**
 * A script's id: a hash of its place, the same on every Mac and wherever
 * the Offlane folder is. A path too long to have a place is hashed as it
 * is. Names are hashed as macOS keeps them on its disks, whichever way
 * their accents were written.
 */
export function scriptIdOfPlace(file: string, roots: PlaceRoots): string {
  const place = toPlace(file, roots) ?? `path:${file}`;
  return createHash('sha256')
    .update(`offlane-script\u0000${place.normalize('NFC')}`)
    .digest('hex')
    .slice(0, 32);
}

/** The ids a script at `file` may have had before: a keyed hash of its
 *  path, as ids were made before they came from places, and its place
 *  before an Offlane folder was in use. */
export function formerScriptIds(
  file: string,
  { key, home }: { key: string | undefined; home: string },
): string[] {
  const ids = [scriptIdOfPlace(file, { home, folder: null })];
  if (key) {
    ids.push(createHmac('sha256', key).update(file).digest('hex').slice(0, 32));
  }
  return ids;
}

/** A script moved, as it really was and is. */
export interface MovedScript {
  from: string;
  to: string;
  /** The SHA-256 of what it holds. */
  hash: string;
}

/** Why scripts couldn't be moved: said to the person as it is. */
export class ScriptsNotMoved extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ScriptsNotMoved';
  }
}

/** How a script is opened to be read: never through a link, and without
 *  waiting, so a named pipe can't hold the core up. */
const READ_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** How its new file is made: only where nothing is, a link included. */
const MAKE_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_NOFOLLOW;

/** How a script being moved is named until it is whole: hidden, so it is
 *  never listed, and cleared away by the next move should a stop leave
 *  one. */
const MOVING = '.offlane-moving-';
/** What a disk without second names for files says when asked for one. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'EXDEV']);

const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

const codeOf = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error
    ? String((error as { code: unknown }).code)
    : '';

/** One file read through one handle: what it holds, if it is a regular
 *  file of the person's of at most a script's size; null otherwise. */
async function readScript(
  file: string,
  uid: number,
): Promise<{ bytes: Buffer; mode: number } | null> {
  let handle: FileHandle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== uid || info.size > MAX_SCRIPT_BYTES) {
      return null;
    }
    const bytes = await handle.readFile();
    if (bytes.length > MAX_SCRIPT_BYTES) return null;
    return { bytes, mode: info.mode };
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Whether a file says in its first lines what it is as a command. */
const saysItIsAScript = (bytes: Buffer) =>
  parseScriptMeta(bytes.subarray(0, SCRIPT_HEAD_BYTES).toString('utf8')) !==
  null;

/** The files in a folder that may be moved, by name, with how many other
 *  things it holds that are left: folders, links, hidden files, others'
 *  files and files too large to be scripts. Nothing if it isn't there. */
async function movable(
  folder: string,
  uid: number,
): Promise<{ names: string[]; left: number }> {
  let names: string[];
  try {
    names = (await readdir(folder)).sort();
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { names: [], left: 0 };
    throw error;
  }
  const found: string[] = [];
  let left = 0;
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const info = isMovableName(name)
      ? await lstat(path.join(folder, name)).catch(() => null)
      : null;
    if (info?.isFile() && info.uid === uid && info.size <= MAX_SCRIPT_BYTES) {
      found.push(name);
    } else {
      left += 1;
    }
  }
  return { names: found, left };
}

/** Whether a folder holds a script that may be moved. */
export async function hasMovableScripts(
  folder: string,
  uid: number,
): Promise<boolean> {
  try {
    return (await movable(await realpath(folder), uid)).names.length > 0;
  } catch {
    return false;
  }
}

/** The most things in a scripts folder looked at for its scripts' names. */
const MAX_NAMES_LOOKED_AT = 1_000;

/** Whether a file's first lines say what it is as a command, read through
 *  one handle that never follows a link or waits: only for a regular file
 *  of the person's of at most a script's size. Nothing else is read. */
async function isScriptFile(file: string, uid: number): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch {
    return false;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== uid || info.size > MAX_SCRIPT_BYTES) {
      return false;
    }
    const head = Buffer.alloc(SCRIPT_HEAD_BYTES);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return saysItIsAScript(head.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * The names of the script commands directly in `folder`, as their files
 * are named, at most `max`: the person's own files there that say what they
 * are as commands, as the launcher lists them once Script Commands are on.
 * Only read: nothing is moved, approved or run, and neither a path nor
 * anything a script holds is given. Nothing if the folder isn't there or
 * isn't a folder.
 */
export async function scriptNamesIn(
  folder: string,
  uid: number,
  max: number,
): Promise<string[]> {
  let real: string;
  try {
    real = await realpath(folder);
    if (!(await lstat(real)).isDirectory()) return [];
  } catch {
    return [];
  }
  const { names } = await movable(real, uid).catch(() => ({
    names: [] as string[],
  }));
  const found: string[] = [];
  for (const name of names.slice(0, MAX_NAMES_LOOKED_AT)) {
    if (found.length >= max) break;
    if (await isScriptFile(path.join(real, name), uid)) found.push(name);
  }
  return found;
}

/** The folder scripts are moved to, made if it isn't there: the person's
 *  own, and nobody else's to change, as nothing in it is run otherwise. */
async function readyFolder(to: string, uid: number): Promise<string> {
  try {
    await mkdir(to, { mode: 0o700 });
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') {
      throw new ScriptsNotMoved(
        'The scripts folder in the Offlane folder couldn’t be made.',
        { cause: error },
      );
    }
  }
  const info = await lstat(to).catch(() => null);
  if (!info?.isDirectory()) {
    throw new ScriptsNotMoved(
      'The scripts folder in the Offlane folder isn’t a folder.',
    );
  }
  if (info.uid !== uid || (info.mode & 0o022) !== 0) {
    throw new ScriptsNotMoved(
      'Others can change what is in the Offlane folder’s scripts folder, so nothing was moved into it.',
    );
  }
  const real = await realpath(to);
  // What a stop left of a move under way: never a script of the person's.
  for (const name of await readdir(real).catch(() => [] as string[])) {
    if (name.startsWith(MOVING)) {
      await unlink(path.join(real, name)).catch(() => {});
    }
  }
  return real;
}

/**
 * Moves the scripts directly in `from` into `to`. Each is written whole in
 * `to` first, under its own name or the first free one after it, never over
 * a file; one already there with the same content, from a move a stop cut
 * short, is taken as moved. Then `switched` is called with every move, and
 * only once it is done is each script taken out of `from`, and only if it
 * still holds what was moved. If anything fails before that, what this
 * wrote in `to` is deleted again, and nothing in `from` is touched.
 * With `removeFolder`, `from` goes too once it is empty.
 */
export async function moveScripts(options: {
  from: string;
  to: string;
  uid: number;
  switched: (moved: readonly MovedScript[]) => Promise<void> | void;
  removeFolder?: boolean;
  /** Only files that say they are script commands: for a folder of the
   *  person's own, which may hold anything else. */
  scriptsOnly?: boolean;
  /** Copied rather than moved: nothing in `from` is taken out. */
  keepSource?: boolean;
}): Promise<{ moved: MovedScript[]; left: number }> {
  const { uid } = options;
  const to = await readyFolder(options.to, uid);
  let from: string | null;
  try {
    from = await realpath(options.from);
  } catch {
    from = null;
  }
  if (from === to) from = null;
  const found = from ? await movable(from, uid) : { names: [], left: 0 };
  let left = found.left;
  const moved: MovedScript[] = [];
  const made: string[] = [];
  const undo = async () => {
    for (const file of made) await unlink(file).catch(() => {});
  };
  try {
    for (const name of found.names) {
      const file = path.join(from as string, name);
      const read = await readScript(file, uid);
      if (!read || (options.scriptsOnly && !saysItIsAScript(read.bytes))) {
        left += 1;
        continue;
      }
      const hash = sha256(read.bytes);
      const placed = await place(to, name, read, hash, uid);
      if (!placed) {
        left += 1;
        continue;
      }
      if (placed.made) made.push(placed.file);
      moved.push({ from: file, to: placed.file, hash });
    }
    await options.switched(moved);
  } catch (error) {
    await undo();
    if (error instanceof ScriptsNotMoved) throw error;
    throw new ScriptsNotMoved(
      'Your scripts couldn’t be moved to the Offlane folder. Nothing was changed.',
      { cause: error },
    );
  }
  if (options.keepSource) return { moved, left };
  // Switched: each is taken out of its old place, unless it was changed
  // there meanwhile, as then that is the person's newer copy. One that
  // can't be taken out is taken out at the next move.
  for (const each of moved) {
    const now = await readScript(each.from, uid);
    if (!now || sha256(now.bytes) !== each.hash) {
      left += now ? 1 : 0;
      continue;
    }
    await unlink(each.from).catch(() => {
      left += 1;
    });
  }
  if (options.removeFolder && from) await rmdir(from).catch(() => {});
  return { moved, left };
}

/**
 * Puts one script in `to`: under the first of its names that is free, or
 * where one of them already holds the same. Null when every name is taken
 * by something else.
 */
async function place(
  to: string,
  name: string,
  read: { bytes: Buffer; mode: number },
  hash: string,
  uid: number,
): Promise<{ file: string; made: boolean } | null> {
  for (const candidate of movedNames(name)) {
    const file = path.join(to, candidate);
    const there = await lstat(file).catch(() => null);
    if (there) {
      if (!there.isFile() || there.size !== read.bytes.length) continue;
      const same = await readScript(file, uid);
      if (same && sha256(same.bytes) === hash) return { file, made: false };
      continue;
    }
    // Written whole beside it first, under a hidden name the launcher
    // never lists, then put in place, never over anything: a stop half-way
    // can't leave a script cut short where it would be run.
    const temp = path.join(to, `${MOVING}${randomUUID()}`);
    const handle = await open(temp, MAKE_FLAGS, 0o600);
    let whole = false;
    try {
      await handle.writeFile(read.bytes);
      // As it was, but never writable by others or run as anyone else.
      await handle.chmod(read.mode & 0o755);
      await handle.sync();
      whole = true;
    } finally {
      await handle.close().catch(() => {});
      if (!whole) await unlink(temp).catch(() => {});
    }
    try {
      if (!(await putInPlace(temp, file))) continue;
    } finally {
      await unlink(temp).catch(() => {});
    }
    return { file, made: true };
  }
  return null;
}

/**
 * Puts a file written beside its place into it: as a second name of the
 * same file, which fails where anything is there already. On a disk that
 * has no second names (one formatted for other computers), it is renamed
 * into place once nothing is seen there. False when something is there.
 */
async function putInPlace(temp: string, file: string): Promise<boolean> {
  try {
    await link(temp, file);
    return true;
  } catch (error) {
    if (codeOf(error) === 'EEXIST') return false;
    if (!NO_LINKS.has(codeOf(error))) throw error;
  }
  if (await lstat(file).catch(() => null)) return false;
  await rename(temp, file);
  return true;
}

/** What the launcher keeps of scripts, as the scripts folder's mover sees
 *  it. */
export interface ScriptsKept {
  /** The folder script commands use; null while they are off. */
  folder(): string | null;
  /** The SHA-256 of what was approved of the script at a path, if any. */
  approval(file: string): string | undefined;
  /** The key ids were keyed hashes with before, if one was made. */
  formerKey(): string | undefined;
  /** Uses `folder` for scripts, with only these approvals, by path. */
  use(folder: string | null, approvals: ReadonlyMap<string, string>): void;
  /** Gives each item id what was kept of the one before it. */
  rename(renamed: ReadonlyMap<string, string>): void;
}

export interface FolderScriptsDeps {
  /** The Offlane folder while it is in use here and may be written; null
   *  where there is none, so nothing here does anything. */
  offlaneFolder: () => string | null;
  /** The scripts folder Offlane made itself before there was an Offlane
   *  folder. Always given. */
  own: string;
  /** The home folder. Always given. */
  home: string;
  kept: ScriptsKept;
  /** Reads the scripts folder again, once it was switched. */
  sync: () => Promise<void>;
  uid?: number;
  log?: (line: string) => void;
}

/** The scripts folder, as an Offlane folder comes into use. */
export class FolderScripts {
  readonly #deps: FolderScriptsDeps;
  /** One move at a time. */
  #moving: Promise<unknown> = Promise.resolve();

  constructor(deps: FolderScriptsDeps) {
    for (const [name, value] of [
      ['own', deps.own],
      ['home', deps.home],
    ] as const) {
      if (typeof value !== 'string' || !path.isAbsolute(value)) {
        throw new Error(`The ${name} folder must be given.`);
      }
    }
    this.#deps = deps;
  }

  #uid(): number {
    return this.#deps.uid ?? process.getuid?.() ?? -1;
  }

  /** The Offlane folder's scripts folder, or null where none is in use. */
  inFolder(): string | null {
    const root = this.#deps.offlaneFolder();
    return root ? scriptsFolderIn(root) : null;
  }

  /** The folder a new scripts folder is: the Offlane folder's if one is in
   *  use, else Offlane's own. */
  defaultFolder(): string {
    return this.inFolder() ?? this.#deps.own;
  }

  /** Whether moving the scripts of a folder the person chose into the
   *  Offlane folder is offered. */
  offered(): boolean {
    return (
      scriptsFolderUse({
        setting: this.#deps.kept.folder(),
        own: this.#deps.own,
        inFolder: this.inFolder(),
        ownHasFiles: false,
      }) === 'offer'
    );
  }

  /** Moves what is in Offlane's own folder into the Offlane folder's, if
   *  one is in use, then reads the scripts folder. Safe to call again: a
   *  move a stop cut short is finished. */
  adopt(): Promise<void> {
    return this.#serial(async () => {
      try {
        const inFolder = this.inFolder();
        let setting = this.#deps.kept.folder();
        // Scripts used from an Offlane folder that is no longer the one in
        // use, as when the folder was moved: the one in use holds them now,
        // so its scripts folder is used, rather than a place that is gone
        // or a copy left behind.
        if (
          inFolder &&
          setting !== null &&
          setting !== inFolder &&
          (await this.#formerFolder(setting))
        ) {
          await this.#switchFrom(setting, inFolder);
          setting = inFolder;
        }
        const use = scriptsFolderUse({
          setting,
          own: this.#deps.own,
          inFolder,
          ownHasFiles: await hasMovableScripts(this.#deps.own, this.#uid()),
        });
        if (use === 'move' && inFolder) {
          await this.#move(this.#deps.own, inFolder, {
            removeFolder: true,
            scriptsOnly: false,
            keepSource: false,
          });
        }
      } catch (error) {
        this.#log(
          error instanceof ScriptsNotMoved
            ? error.message
            : 'Your scripts couldn’t be moved to the Offlane folder.',
        );
      } finally {
        await this.#deps.sync();
      }
    });
  }

  /** The person said yes to the offer: the script commands in the folder
   *  they chose are moved into the Offlane folder's, which is used from
   *  then on. The folder they chose stays, with anything else in it.
   *  Throws ScriptsNotMoved, with what to say. */
  moveOffered(): Promise<void> {
    return this.#serial(async () => {
      const inFolder = this.inFolder();
      const chosen = this.#deps.kept.folder();
      if (!inFolder || !this.offered() || !chosen) {
        throw new ScriptsNotMoved('There are no scripts to move.');
      }
      try {
        await this.#move(chosen, inFolder, {
          removeFolder: false,
          scriptsOnly: true,
          keepSource: false,
        });
      } finally {
        await this.#deps.sync();
      }
    });
  }

  /**
   * Before the Offlane folder stops being used: its scripts are copied
   * into Offlane's own folder, which script commands use from then on if
   * they used the Offlane folder's, with the approvals of those copied
   * whole and what the launcher learnt of them. The folder keeps its own
   * copies, as it stays as it is. Nothing is done when no Offlane folder is
   * in use or the person's own folder is used. Throws ScriptsNotMoved, with
   * what to say.
   */
  copyBack(): Promise<void> {
    return this.#serial(async () => {
      const inFolder = this.inFolder();
      const setting = this.#deps.kept.folder();
      if (!inFolder || (setting !== null && setting !== inFolder)) return;
      try {
        await this.#move(inFolder, this.#deps.own, {
          removeFolder: false,
          scriptsOnly: false,
          keepSource: true,
        });
      } catch (error) {
        throw new ScriptsNotMoved(
          'Your scripts couldn’t be copied back from the Offlane folder. Nothing was changed.',
          { cause: error },
        );
      } finally {
        await this.#deps.sync();
      }
    });
  }

  /** Whether `folder` is the scripts folder of an Offlane folder other than
   *  the one in use: one that is still an Offlane folder, or is gone
   *  altogether, as one moved or binned is. A folder of that shape that is
   *  there and is no Offlane folder is the person's own. */
  async #formerFolder(folder: string): Promise<boolean> {
    const root = offlaneRootOfScripts(folder);
    if (!root || (await this.#isCurrent(root))) return false;
    if (await isOfflaneFolder(root)) return true;
    return (await lstat(root).catch(() => null)) === null;
  }

  /** Whether `root` is the Offlane folder in use, however it is reached. */
  async #isCurrent(root: string): Promise<boolean> {
    const current = this.#deps.offlaneFolder();
    if (!current) return false;
    if (root === current) return true;
    const real = await realpath(root).catch(() => null);
    return (
      real !== null && real === (await realpath(current).catch(() => null))
    );
  }

  /**
   * Script commands go from a former Offlane folder's scripts folder to
   * the one in use, which holds them now. Nothing is moved: what is there
   * is theirs. An approval follows a script there of the same name, only
   * if it holds exactly what was approved. Its id comes from its place in
   * the folder, which is the same, so what was learnt of it stays.
   */
  async #switchFrom(former: string, inFolder: string): Promise<void> {
    const { kept } = this.#deps;
    const uid = this.#uid();
    const to = await readyFolder(inFolder, uid);
    const approvals = new Map<string, string>();
    for (const name of (await movable(to, uid)).names) {
      const approved = kept.approval(path.join(former, name));
      if (!approved) continue;
      const file = path.join(to, name);
      const read = await readScript(file, uid);
      if (read && sha256(read.bytes) === approved)
        approvals.set(file, approved);
    }
    // The person chose another folder meanwhile: theirs is the newer choice.
    if (kept.folder() !== former) return;
    kept.use(inFolder, approvals);
  }

  async #move(
    from: string,
    to: string,
    how: { removeFolder: boolean; scriptsOnly: boolean; keepSource: boolean },
  ) {
    const { kept } = this.#deps;
    const before = kept.folder();
    await moveScripts({
      from,
      to,
      uid: this.#uid(),
      ...how,
      switched: async (moved) => {
        // The person chose another folder, or turned scripts off, while
        // these were being written: theirs is the newer choice, so what
        // was written goes again and nothing is switched.
        if (kept.folder() !== before) {
          throw new ScriptsNotMoved(
            'The scripts folder was changed meanwhile, so nothing was moved.',
          );
        }
        const home = await realpath(this.#deps.home).catch(
          () => this.#deps.home,
        );
        const root = this.#deps.offlaneFolder();
        const folder = root ? await realpath(root).catch(() => root) : null;
        const key = kept.formerKey();
        // Approvals of the scripts moved follow them: what was approved
        // here, of the same content. Those of scripts left behind go, as
        // for any other change of folder.
        const approvals = new Map<string, string>();
        const ids = new Map<string, string>();
        for (const { from: was, to: now, hash } of moved) {
          if (kept.approval(was) === hash) approvals.set(now, hash);
          const id = scriptIdOfPlace(now, { home, folder });
          for (const former of [
            scriptIdOfPlace(was, { home, folder }),
            ...formerScriptIds(was, { key, home }),
          ]) {
            if (former !== id && !ids.has(former)) ids.set(former, id);
          }
        }
        // Off stays off: the folder moved to is used once turned on. One
        // already in use stays so, with every approval it has: what is
        // moved in then was left in a folder no longer used, whose
        // approvals went when it stopped being used.
        if (before !== null && before !== to) {
          kept.use(to, approvals);
        }
        kept.rename(scriptRenames(ids));
      },
    });
  }

  /**
   * The scripts just listed, by id and where each really is: any id one
   * had before is given its new one, so what the launcher learnt of it,
   * its alias, hotkey and pin follow it. Nothing is written when none of
   * the ids before is kept.
   */
  async carry(listed: readonly { id: string; file: string }[]): Promise<void> {
    const key = this.#deps.kept.formerKey();
    const home = await realpath(this.#deps.home).catch(() => this.#deps.home);
    // Each folder listed, once: the Offlane folder it is the scripts folder
    // of, if that is no longer in use, as the scripts there had their place
    // in it as ids while it was.
    const formerRoots = new Map<string, string | null>();
    const ids = new Map<string, string>();
    for (const { id, file } of listed) {
      const dir = path.dirname(file);
      if (!formerRoots.has(dir)) {
        formerRoots.set(dir, await this.#formerRootOf(dir));
      }
      const root = formerRoots.get(dir) ?? null;
      for (const former of [
        ...(root ? [scriptIdOfPlace(file, { home, folder: root })] : []),
        ...formerScriptIds(file, { key, home }),
      ]) {
        if (former !== id && !ids.has(former)) ids.set(former, id);
      }
    }
    if (ids.size > 0) this.#deps.kept.rename(scriptRenames(ids));
  }

  /** The Offlane folder, as it really is, that `dir` is the scripts folder
   *  of, if it is an Offlane folder not in use; null otherwise. */
  async #formerRootOf(dir: string): Promise<string | null> {
    const root = offlaneRootOfScripts(dir);
    if (!root || (await this.#isCurrent(root))) return null;
    if (!(await isOfflaneFolder(root))) return null;
    return realpath(root).catch(() => null);
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#moving.then(work, work);
    this.#moving = next.catch(() => {});
    return next;
  }

  #log(line: string): void {
    try {
      this.#deps.log?.(line);
    } catch {
      // A log that fails is never the scripts' problem.
    }
  }
}
