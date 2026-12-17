// SPDX-License-Identifier: GPL-3.0-or-later
// Updates the Offlane folder's `support` part to the support version this
// Offlane writes, through every migration in between, in order, and puts
// back the copy from before an update when the person asks. Only the
// folder's one owner (./saver.ts) calls this, in turn with the rest of its
// work, so nothing else writes to the folder meanwhile.
//
// An update never changes `support` itself until the new one is checked:
//
// 1. `support` is copied to this Mac, where the copy is kept for 30 days
//    for Settings to put back.
// 2. It is copied again beside itself, under a hidden name, every file
//    compared with the one it came from. Each migration is run on that copy,
//    in order, then every file in it is read back whole, and each migration
//    may count what it made.
// 3. A short list of what goes where is written beside `support`. From
//    here on, a stop at any moment is finished from the list, before
//    anything reads the folder, by whichever Mac uses it next.
// 4. `support` is moved aside, the new one is moved in, its version file is
//    written last, the list is taken away, then the old one.
//
// A stop or a failure before the list leaves `support` as it was, to the
// byte: what was made beside it is cleared away, now or at the next look.
// Nothing here has a default place: the folder's path and this Mac's notes
// folder are always given, so no test can reach a real Offlane folder.
// No Electron import.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';

import { SUPPORT, SUPPORT_FILES } from '../../shared/folder/layout';
import { KEY_LOCK, USED_BY, USED_BY_NAME } from '../../shared/folder/saving';
import {
  ASIDE,
  type BeforeAbout,
  type BeforeFound,
  beforeToDrop,
  goneName,
  isGone,
  isStepCopy,
  latestBefore,
  MAX_SWAP_LIST_BYTES,
  nextSwapStep,
  readBeforeAbout,
  readSwapList,
  STAGED,
  stagedFor,
  stepsBetween,
  SWAP_LIST,
  type SwapList,
} from '../../shared/folder/migrating';
import { afterMigration, VERSION_FILE } from '../../shared/folder/version';
import { clearMoving, CopyFailed, copyFolder } from './copy';
import { type FolderFault, faultOf, writeSupportFile } from './disk';
import type { Migration, MigrationFolders } from './migrations';
import { readNote, writeNote } from './noteFile';

/** Where this Mac keeps its copies of `support` from before an update, in
 *  the core's notes folder; never in the Offlane folder. */
export const BEFORE_DIR = 'before-update';
/** Each copy's note, beside the copy. */
export const BEFORE_ABOUT = 'about.json';
/** How a copy's folder is named: when it was made, and a few random
 *  characters so two are never one. */
const BEFORE_NAME = /^\d{1,16}-[0-9a-f]{12}$/;

/** The most entries a new `support` is read back for, and how deep. */
const MAX_ENTRIES = 1_000_000;
const MAX_DEPTH = 64;

/** Each step that changes something on a disk, in the order an update takes
 *  them. Tests stop an update at each one, or make the disk fail there. */
export type MigrateOp =
  | 'copy-before'
  | 'copy-staged'
  | 'run'
  | 'check'
  | 'write-list'
  | 'move-aside'
  | 'move-in'
  | 'write-version'
  | 'remove-list'
  | 'clear'
  /** Once what is cleared away has its leftover name, before it is
   *  emptied. */
  | 'empty';

/** Called before each step; for tests, which throw from it. */
export type StepHook = (op: MigrateOp) => void | Promise<void>;

/** What an update or a put back came to. */
export type MigrateResult =
  | { ok: true; version: number }
  | {
      ok: false;
      /** `password`: a migration opens what is locked, and the folder's
       *  key isn't on this Mac. `stopped`: Offlane stopped first. `failed`:
       *  it couldn't be made, and `fault` says what the disk said, if it
       *  was the disk. `none`: there is no copy to put back. */
      why: 'password' | 'stopped' | 'failed' | 'none';
      fault?: FolderFault;
      /** Set once the swap has begun: its list stays, and the next look
       *  at the folder finishes it. */
      swapping?: true;
      /** Set where `fault` is this Mac's own disk filling as the copy from
       *  before was kept on it, not the Offlane folder's: looking at the
       *  folder again changes nothing until room is made here. */
      onThisMac?: true;
    };

/** What a failed update or put back says, from what was thrown, and whether
 *  it was thrown as this Mac's copy from before was being kept. */
function failedWith(error: unknown, keeping: boolean): MigrateResult {
  const fault = faultIn(error);
  return {
    ok: false,
    why: 'failed',
    ...(fault === 'failed' ? {} : { fault }),
    // Only writing fills a disk, and while the copy is kept the only
    // writing is to this Mac's notes; the folder is only read.
    ...(keeping && fault === 'full' && { onThisMac: true as const }),
  };
}

/** Why an update was given up, with nothing wrong with the disk. */
class NotMade extends Error {
  constructor(why: string) {
    super(why);
    this.name = 'NotMade';
  }
}

/** The disk's fault in an error, looking through a failed copy to what made
 *  it fail. */
function faultIn(error: unknown): FolderFault {
  if (error instanceof CopyFailed) return faultOf(error.cause);
  return faultOf(error);
}

/** What is at `at`, without following a link. */
async function kindAt(at: string): Promise<'missing' | 'folder' | 'other'> {
  try {
    const info = await lstat(at);
    return info.isDirectory() ? 'folder' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

/** Writes a small file whole at the top of the Offlane folder: beside the
 *  old one first, then swapped in. The folder itself is never made here,
 *  as a folder that has gone is away, not to be made again on this disk. */
async function writeTop(root: string, name: string, text: string) {
  const file = path.join(root, name);
  const temp = path.join(root, `${name}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const handle = await open(
      temp,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Clears away what a stop left at the top of the Offlane folder: a list
 *  half written, a copy half made, the copies the steps of an update
 *  before its last made, and what was being cleared away. Only names this
 *  part uses. */
async function clearLeftovers(root: string): Promise<void> {
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    if (name.startsWith(`${SWAP_LIST}.`) && name.endsWith('.tmp')) {
      await rm(path.join(root, name), { force: true }).catch(() => {});
    } else if (isStepCopy(name) || isGone(name)) {
      await rm(path.join(root, name), { recursive: true, force: true }).catch(
        () => {},
      );
    }
  }
  await clearMoving(root);
}

/**
 * Gives each file a copy made the owner's mark to run it again, where the
 * file it came from had it: a copy is made private, which takes the mark
 * away, and a script in `support` would then no longer run. Nothing else
 * of a file's permissions is copied.
 */
async function keepRunnable(from: string, to: string): Promise<void> {
  const walk = async (src: string, dst: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    for (const entry of await readdir(dst, { withFileTypes: true })) {
      const inner = path.join(src, entry.name);
      const out = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        await walk(inner, out, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await lstat(inner).catch(() => null);
      if (info?.isFile() && (info.mode & 0o100) !== 0) {
        await chmod(out, 0o700);
      }
    }
  };
  await walk(from, to, 0);
}

/**
 * Reads every file under `dir` back whole, through one handle each, and
 * gives how many there are. A link or anything else that isn't a file or a
 * folder is refused: what an update made must be plain files only.
 */
export async function readBack(dir: string): Promise<number> {
  let files = 0;
  let entries = 0;
  const buffer = Buffer.alloc(64 * 1024);
  const walk = async (at: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw new NotMade('Too deep.');
    for (const entry of await readdir(at, { withFileTypes: true })) {
      if ((entries += 1) > MAX_ENTRIES) throw new NotMade('Too many.');
      const inner = path.join(at, entry.name);
      if (entry.isDirectory()) {
        await walk(inner, depth + 1);
        continue;
      }
      if (!entry.isFile()) throw new NotMade('Not a file.');
      const handle = await open(
        inner,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw new NotMade('Not a file.');
        let read = 0;
        for (;;) {
          const { bytesRead } = await handle.read(
            buffer,
            0,
            buffer.length,
            null,
          );
          if (bytesRead === 0) break;
          read += bytesRead;
        }
        if (read !== info.size) throw new NotMade('Cut short.');
      } finally {
        await handle.close().catch(() => {});
      }
      files += 1;
    }
  };
  await walk(dir, 0);
  return files;
}

/** What finishing a swap found. */
export type SwapFinished =
  /** There was none, or nothing of one was left. */
  | 'nothing'
  /** One a stop left half-done was finished. */
  | 'finished'
  /** What is there can't have come from a swap of ours, or its list can't
   *  be read: nothing was touched. */
  | 'stuck';

/**
 * Finishes a swap a stop left half-done, from its list, and clears away
 * what an update stopped before its swap left behind. Called before
 * anything else reads the folder. A folder that isn't there is left for
 * whoever reads it next to find away. `folderId`, where known, must be the
 * list's: one written in another folder's place is never acted on.
 *
 * Only the Mac the folder is used by calls this: another Mac writes
 * nothing to it, and what is there may be an update the other is making.
 */
export async function finishSwap(
  root: string,
  options: { folderId?: string; step?: StepHook } = {},
): Promise<SwapFinished> {
  const step = options.step ?? (() => {});
  if ((await kindAt(root).catch(() => 'missing' as const)) !== 'folder') {
    return 'nothing';
  }
  const text = await readNote(root, SWAP_LIST, MAX_SWAP_LIST_BYTES);
  let list: SwapList | null = null;
  if (text !== null) {
    try {
      list = readSwapList(JSON.parse(text));
    } catch {
      list = null;
    }
    // A list that can't be read says nothing of where things are.
    if (!list) return 'stuck';
    if (options.folderId !== undefined && list.folderId !== options.folderId) {
      return 'stuck';
    }
  } else if (
    (await kindAt(path.join(root, SWAP_LIST)).catch(() => 'other')) !==
    'missing'
  ) {
    // A list that is there but can't be read now, as a disk that fails to
    // read it would have it, is not no list: taken as none, what is left
    // of the swap would be cleared away with its version file unwritten.
    return 'stuck';
  }
  const support = path.join(root, SUPPORT);
  const staged = path.join(root, STAGED);
  const aside = path.join(root, ASIDE);
  let finished = false;
  for (;;) {
    const kinds = await Promise.all([
      kindAt(support),
      kindAt(staged),
      kindAt(aside),
    ]);
    // A file or a link where a folder of ours should be: put there by
    // something else, so nothing is touched.
    if (kinds.includes('other')) return 'stuck';
    const [hasSupport, hasStaged, hasAside] = kinds.map(
      (kind) => kind === 'folder',
    );
    const next = nextSwapStep(list, {
      support: hasSupport,
      staged: hasStaged,
      aside: hasAside,
    });
    switch (next) {
      case 'nothing':
        await clearLeftovers(root);
        return finished ? 'finished' : 'nothing';
      case 'clear':
        try {
          await step('clear');
          await clearAway(root, staged, step);
          await clearAway(root, aside, step);
        } catch (error) {
          // Once a swap is done, what is left beside it is only cleared
          // away, and the next look tries again.
          if (finished) return 'finished';
          throw error;
        }
        continue;
      case 'move-aside':
        await step('move-aside');
        if (await renameUnlessTaken(support, aside)) {
          // Read just before another run finished the swap, this one may
          // have moved the new `support` aside: with the list gone, it is
          // moved straight back, and the swap is over.
          if (
            (await kindAt(path.join(root, SWAP_LIST)).catch(() => 'other')) ===
            'missing'
          ) {
            await rename(aside, support);
            return 'finished';
          }
        }
        continue;
      case 'move-in':
        await step('move-in');
        await renameUnlessTaken(staged, support);
        continue;
      case 'write-version': {
        const done = list as SwapList;
        if (done.versionFile !== null) {
          await step('write-version');
          await writeSupportFile(
            root,
            `${SUPPORT}/${VERSION_FILE}`,
            Buffer.from(done.versionFile, 'utf8'),
          );
        }
        await step('remove-list');
        await rm(path.join(root, SWAP_LIST), { force: true });
        list = null;
        finished = true;
        // The old one is cleared away as any left behind is.
        continue;
      }
      case 'stuck':
        // Another Mac finishing the same swap may have taken its last
        // steps meanwhile: with its list gone, the swap is over.
        if (
          list &&
          (await kindAt(root).catch(() => 'missing')) === 'folder' &&
          (await kindAt(path.join(root, SWAP_LIST)).catch(() => 'other')) ===
            'missing'
        ) {
          list = null;
          finished = true;
          continue;
        }
        return 'stuck';
    }
  }
}

/** Takes one step of a listed swap. Where what it moves is gone and is
 *  where it goes, another Mac finishing the same swap took the step first,
 *  and the swap goes on from what is there now; where neither is there,
 *  the folder is away, and that is said. */
async function renameUnlessTaken(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if ((await kindAt(to).catch(() => 'missing')) !== 'folder') throw error;
    return false;
  }
}

/** Clears a folder of the swap away. It is first given a hidden name of
 *  its own, and only then emptied, so nothing moved to its place later
 *  can land on a folder half emptied. One gone already is no matter. */
async function clearAway(
  root: string,
  at: string,
  step: StepHook,
): Promise<void> {
  const gone = path.join(root, goneName(randomBytes(6).toString('hex')));
  try {
    await rename(at, gone);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  await step('empty');
  await rm(gone, { recursive: true, force: true });
}

// ---- Copies kept on this Mac

/** Every copy this Mac keeps, with its note where that can be read. */
export async function listBefore(notes: string): Promise<BeforeFound[]> {
  const dir = path.join(notes, BEFORE_DIR);
  const names = await readdir(dir).catch(() => [] as string[]);
  const found: BeforeFound[] = [];
  for (const name of names) {
    if (!BEFORE_NAME.test(name)) continue;
    const text = await readNote(path.join(dir, name), BEFORE_ABOUT, 4096);
    let about: BeforeAbout | null = null;
    try {
      about = text === null ? null : readBeforeAbout(JSON.parse(text));
    } catch {
      about = null;
    }
    found.push({ name, about });
  }
  return found;
}

/** Deletes the copies kept more than 30 days, and any left half made. */
export async function dropOldBefore(notes: string, now: number) {
  const dir = path.join(notes, BEFORE_DIR);
  for (const name of beforeToDrop(await listBefore(notes), now)) {
    await rm(path.join(dir, name), { recursive: true, force: true });
  }
}

/** The copy Put Back would restore for a folder, or null. */
export async function beforeFor(
  notes: string,
  folderId: string,
  now: number,
): Promise<BeforeAbout | null> {
  return latestBefore(await listBefore(notes), folderId, now)?.about ?? null;
}

/**
 * Copies `support` to this Mac, checked file by file, and notes what it is
 * once it is whole. Gives the copy's folder. Anything that can't be copied
 * (a link) refuses it: a copy that lacks something can't be what is put
 * back.
 */
async function keepBefore(
  root: string,
  notes: string,
  about: BeforeAbout,
  stopped: () => boolean,
): Promise<string> {
  const dir = path.join(
    notes,
    BEFORE_DIR,
    `${about.at}-${randomBytes(6).toString('hex')}`,
  );
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    const copied = await copyFolder(
      path.join(root, SUPPORT),
      path.join(dir, SUPPORT),
      { stopped },
    );
    if (copied.left > 0) throw new NotMade('Something can’t be copied.');
    await keepRunnable(path.join(root, SUPPORT), path.join(dir, SUPPORT));
    await writeNote(dir, BEFORE_ABOUT, `${JSON.stringify(about)}\n`);
    return dir;
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// ---- Updating

export interface MigrateDeps {
  /** The Offlane folder. Always given; there is no default. */
  root: string;
  /** The core's notes folder on this Mac, where the copy from before is
   *  kept. Never in the Offlane folder. */
  notes: string;
  /** The folder's id, as its own file says. */
  folderId: string;
  /** The support version the folder is at, and its version file as read,
   *  whose keys this Offlane doesn't know are kept. */
  from: number;
  versionFile: object;
  /** The support version to update it to. */
  to: number;
  migrations: readonly Migration[];
  /** This Offlane's version, as the version file records. */
  appVersion: string;
  now: () => number;
  /** The folder's key, where this Mac has it. */
  key: Buffer | null;
  /** Whether Offlane has stopped: an update not yet swapped in is given
   *  up, and made again at the next start. */
  stopped: () => boolean;
  step?: StepHook;
}

/**
 * Updates the folder from `from` to `to`. On anything but success before
 * the swap begins, `support` is as it was and nothing made is left; once
 * the swap has begun, a failure leaves its list, and the next look at the
 * folder finishes it.
 */
export async function migrateFolder(deps: MigrateDeps): Promise<MigrateResult> {
  const step = deps.step ?? (() => {});
  const steps = stepsBetween(deps.from, deps.to, deps.migrations);
  if (!steps) return { ok: false, why: 'failed' };
  const key = deps.key;
  if (steps.some((each) => each.opensLocked) && !key) {
    return { ok: false, why: 'password' };
  }
  // The version file is worked out first, so an update whose record can't
  // be made never begins.
  let versionFile: object = deps.versionFile;
  try {
    for (const each of steps) {
      versionFile = afterMigration(versionFile, {
        to: each.to,
        needs: each.needs,
        by: deps.appVersion,
        at: new Date(deps.now()),
      });
    }
  } catch {
    return { ok: false, why: 'failed' };
  }
  const support = path.join(deps.root, SUPPORT);
  const staged = path.join(deps.root, STAGED);
  // Anything a swap left that isn't ours to clear away stops the update
  // before it begins, with nothing touched.
  if (!(await readyForSwap(deps))) return { ok: false, why: 'failed' };
  let before: string | null = null;
  let keeping = false;
  try {
    keeping = true;
    await step('copy-before');
    before = await keepBefore(
      deps.root,
      deps.notes,
      {
        v: 1,
        folderId: deps.folderId,
        version: deps.from,
        at: deps.now(),
        why: 'update',
      },
      deps.stopped,
    );
    keeping = false;
    // Each step is made in a copy of its own, from the folder as the step
    // before left it, and checked right after it runs, so an update of
    // several steps goes through exactly what one at a time would. A
    // step's copy is cleared away once the next step's is checked.
    let from = support;
    for (const [index, each] of steps.entries()) {
      if (deps.stopped()) throw new NotMade('Stopped.');
      const into = path.join(
        deps.root,
        stagedFor(each.to, index === steps.length - 1),
      );
      await step('copy-staged');
      const copied = await copyFolder(from, into, { stopped: deps.stopped });
      if (copied.left > 0) throw new NotMade('Something can’t be copied.');
      await keepRunnable(from, into);
      if (deps.stopped()) throw new NotMade('Stopped.');
      await step('run');
      await each.run(foldersFor(from, into, each, key));
      if (deps.stopped()) throw new NotMade('Stopped.');
      await step('check');
      await readBack(into);
      if (
        each.check &&
        !(await each.check(foldersFor(from, into, each, key)))
      ) {
        throw new NotMade('It doesn’t hold everything.');
      }
      if (from !== support) await rm(from, { recursive: true, force: true });
      from = into;
    }
    if (deps.stopped()) throw new NotMade('Stopped.');
  } catch (error) {
    // `support` was never touched: what was made beside it, and this Mac's
    // copy of it, which is of nothing that changed, are cleared away.
    // The steps' own copies go with what `clearLeftovers` clears.
    await rm(staged, { recursive: true, force: true }).catch(() => {});
    await clearLeftovers(deps.root).catch(() => {});
    if (before)
      await rm(before, { recursive: true, force: true }).catch(() => {});
    if (deps.stopped()) return { ok: false, why: 'stopped' };
    return failedWith(error, keeping);
  }
  return swapIn(deps.root, deps.folderId, step, {
    why: 'update',
    from: deps.from,
    to: deps.to,
    versionFile: `${JSON.stringify(versionFile, null, 2)}\n`,
  });
}

/** What one migration is given: the key only if it opens what is locked. */
function foldersFor(
  from: string,
  into: string,
  migration: Migration,
  key: Buffer | null,
): MigrationFolders {
  return migration.opensLocked && key ? { from, into, key } : { from, into };
}

/** Clears away what an earlier update left; false where a swap is under
 *  way that can't be finished, or the folder can't be looked at. */
async function readyForSwap(deps: {
  root: string;
  folderId: string;
  step?: StepHook;
}): Promise<boolean> {
  try {
    const finished = await finishSwap(deps.root, {
      folderId: deps.folderId,
      ...(deps.step && { step: deps.step }),
    });
    return finished !== 'stuck';
  } catch {
    return false;
  }
}

/** Writes the list, then swaps the new `support` in, from the list. */
async function swapIn(
  root: string,
  folderId: string,
  step: StepHook,
  swap: Omit<SwapList, 'v' | 'folderId'>,
): Promise<MigrateResult> {
  try {
    await step('write-list');
    await writeTop(
      root,
      SWAP_LIST,
      `${JSON.stringify({ v: 1, folderId, ...swap })}\n`,
    );
    const finished = await finishSwap(root, { folderId, step });
    if (finished !== 'finished') throw new NotMade('Not swapped.');
    return { ok: true, version: swap.to };
  } catch (error) {
    // The list, once written, stays: the next look finishes the swap.
    const written =
      (await readNote(root, SWAP_LIST, MAX_SWAP_LIST_BYTES)) !== null;
    const fault = faultIn(error);
    return {
      ok: false,
      why: 'failed',
      ...(fault === 'failed' ? {} : { fault }),
      ...(written && { swapping: true as const }),
    };
  }
}

// ---- Putting back

/** The most the folder's own file may hold, read to put a copy back. */
const MAX_OWN_FILE_BYTES = 1024 * 1024;

/**
 * Gives the copy being put back the folder's own file's use, with the name
 * of the Mac that uses it, and password as they are now, not as they were
 * before the update: putting back what the folder held never undoes which
 * Mac took it on since, or a password set since. Everything else of the
 * file is the copy's.
 */
async function keepUseAndPassword(support: string, staged: string) {
  const read = async (dir: string) => {
    const text = await readNote(dir, SUPPORT_FILES.folder, MAX_OWN_FILE_BYTES);
    const value: unknown = text === null ? null : JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new NotMade('The folder’s own file can’t be read.');
    }
    return value as Record<string, unknown>;
  };
  const now = await read(support);
  const kept = await read(staged);
  for (const name of [USED_BY, USED_BY_NAME, KEY_LOCK]) {
    if (Object.hasOwn(now, name)) kept[name] = now[name];
    else delete kept[name];
  }
  await writeNote(
    staged,
    SUPPORT_FILES.folder,
    `${JSON.stringify(kept, null, 2)}\n`,
  );
}

export interface PutBackDeps {
  root: string;
  notes: string;
  folderId: string;
  /** The support version the folder is at now. */
  version: number;
  now: () => number;
  stopped: () => boolean;
  step?: StepHook;
}

/**
 * Puts back the latest copy from before an update. What the folder holds
 * now is kept on this Mac first, as a copy of its own, so that putting one
 * back loses nothing: scripts, whose only copy is the folder's, included.
 */
export async function putBack(deps: PutBackDeps): Promise<MigrateResult> {
  const step = deps.step ?? (() => {});
  const found = latestBefore(
    await listBefore(deps.notes),
    deps.folderId,
    deps.now(),
  );
  if (!found?.about) return { ok: false, why: 'none' };
  const staged = path.join(deps.root, STAGED);
  if (!(await readyForSwap(deps))) return { ok: false, why: 'failed' };
  let kept: string | null = null;
  let keeping = false;
  try {
    keeping = true;
    await step('copy-before');
    kept = await keepBefore(
      deps.root,
      deps.notes,
      {
        v: 1,
        folderId: deps.folderId,
        version: deps.version,
        at: deps.now(),
        why: 'put-back',
      },
      deps.stopped,
    );
    keeping = false;
    await step('copy-staged');
    const from = path.join(deps.notes, BEFORE_DIR, found.name, SUPPORT);
    const copied = await copyFolder(from, staged, { stopped: deps.stopped });
    if (copied.left > 0) throw new NotMade('Something can’t be copied.');
    await keepRunnable(from, staged);
    await keepUseAndPassword(path.join(deps.root, SUPPORT), staged);
    await step('check');
    await readBack(staged);
    if (deps.stopped()) throw new NotMade('Stopped.');
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
    await clearLeftovers(deps.root).catch(() => {});
    if (kept) await rm(kept, { recursive: true, force: true }).catch(() => {});
    if (deps.stopped()) return { ok: false, why: 'stopped' };
    return failedWith(error, keeping);
  }
  // The copy holds its own version file, as it was.
  return swapIn(deps.root, deps.folderId, step, {
    why: 'put-back',
    from: deps.version,
    to: found.about.version,
    versionFile: null,
  });
}
