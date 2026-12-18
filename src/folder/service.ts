// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder as the core's methods see it: which folder is in use,
// choosing one, its password, saving now, Check Folder, moving it and
// letting it go. It is the only part that starts or ends a folder's session
// (./session.ts), and through it the folder's one owner, which still does
// every write in the folder; this part writes only this Mac's own note of
// which folder is in use, in the core's notes folder, and makes a new
// folder's layout as it is chosen (./place.ts).
//
// This Mac's note of the folder is its mark (./place.ts): where it was, its
// id and its numbers on its disk, so a folder renamed or moved on the same
// disk is found again at the next start. A folder that is found in the
// marked place with another id is never used in its stead.
//
// A folder that is in use already, perhaps by another Mac, is looked inside
// before it is opened (./look.ts): what it holds, whether it has a
// password, and whether it came over incomplete. Opened with the person's
// choice of what is done where this Mac and the folder differ, its
// password is tried first, so a wrong one changes nothing; then it is
// opened, and its owner takes each part in by that choice (./saver.ts).
//
// Where results were saved before the save folder was set inside the folder
// in use, to its `data`, is noted on this Mac too: stopping the folder gives
// that place back, or the Downloads folder where it has gone, so results
// are never left going to a folder Offlane no longer uses.
//
// A move copies the folder and leaves it whole where it was. Where it was is
// noted on this Mac, with its numbers on its disk, so it can be offered to
// the person to put in the Trash: only that same folder is ever sent there,
// never one put in its place since, never the folder in use, and never one
// where results are still saved.
//
// What changes the folder is done one at a time, in the order asked. Every
// argument is untrusted: a path is judged as a picked folder always is
// (shared/folder/pick.ts), and a password as the folder's key allows.
//
// No Electron import: everything is passed in, so tests run under Node with
// a temporary folder; nothing here has a default place.
import { lstat, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  FOLDER_REFUSALS,
  type FolderChecked,
  type FolderChosen,
  type FolderOldDone,
  type FolderOpen,
  type FolderPasswordSet,
  type FolderPick,
  type FolderResults,
  type FolderUse,
  type FolderView,
  OLD_NOTES,
  RESULTS_NOTES,
  type ResultsGoBack,
} from '../../shared/folder/api';
import {
  FOLDER_KEY_PROBLEMS,
  FORGOTTEN_PASSWORD_NOTE,
  folderPasswordProblem,
} from '../../shared/folder/password';
import { SUPPORT } from '../../shared/folder/layout';
import { PICK_REFUSALS, type PickNote } from '../../shared/folder/pick';
import { MIGRATION_WORDS } from '../../shared/folder/migrating';
import {
  FOLDER_STATE_WORDS,
  PRIVATE_WORDS,
  QUIT_SAVE_MS,
} from '../../shared/folder/saving';
import {
  type ClashChoice,
  isClashChoice,
  shortWords,
} from '../../shared/folder/opening';
import {
  readStillNeededCursor,
  type StillNeededGathered,
  type StillNeededPage,
  stillNeededPage,
} from '../../shared/folder/stillNeeded';
import { folderNeeds } from '../../shared/folder/version';
import {
  catchUp,
  clearMoving,
  type Copied,
  copyFolder,
  folderBytes,
  freeBytes,
  wasFull,
} from './copy';
import type { OfflaneFolderInUse } from './inUse';
import { lookInside, readOwnFile } from './look';
import { forgetOpening } from './saver';
import {
  keyFitsLock,
  lockFolderKey,
  makeFolderKey,
  unlockFolderKey,
} from './key';
import type { MacFolderKey } from './macKey';
import { BEFORE_DIR } from './migrate';
import { readNote, removeNote, writeNote } from './noteFile';
import {
  checkFolder,
  examinePick,
  type FindOptions,
  type FolderMark,
  findFolder,
  isMarked,
  makeFolder,
  markFolder,
  type PickContext,
} from './place';
import { PUT_BACK_FILE } from './saver';
import { ScriptsNotMoved } from './scripts';
import type { FolderSession } from './session';

/** This Mac's note of the folder in use, in the notes folder. */
export const CHOSEN_FILE = 'chosen.json';
/** This Mac's note of a move under way: where its copy is made. */
export const MOVING_FILE = 'moving.json';
/** This Mac's note of where the folder was before its last move, left
 *  whole there for the person to put in the Trash. */
export const OLD_FILE = 'old.json';
/** This Mac's note of where results were saved before the save folder was
 *  set inside the folder in use, given back when the folder is stopped. */
export const RESULTS_BEFORE_FILE = 'results-before.json';
/** Room left over on a disk a folder is moved to, beyond what it holds:
 *  what is saved while it is copied, and the disk's own needs. */
const MOVE_SPARE_BYTES = 16 * 1024 * 1024;
const MAX_CHOSEN_BYTES = 16 * 1024;

export interface FolderServiceDeps {
  /** The core's notes folder on this Mac. Always given; never in the
   *  Offlane folder. */
  notes: string;
  /** What a picked folder is judged against. */
  pick: PickContext;
  /** This Offlane's version, as a new folder's version file records. */
  writtenBy: string;
  /** Makes the session of the folder at `root`, every part joined. */
  open: (root: string, folderId: string) => FolderSession;
  macKey: MacFolderKey;
  /** Which folder the parts that keep out of it are told is in use. */
  inUse: OfflaneFolderInUse;
  /** The folder in use changed place, came into use or was let go of. */
  changed?: () => void;
  /** Where results are saved: one inside the folder moves with it. */
  saveFolder?: {
    get: () => string;
    set: (dir: string) => void | Promise<void>;
    /** Holds back work that would save results, and waits for what is
     *  under way, until the release it gives back is called. */
    hold?: () => Promise<() => void>;
    /** Points work not yet finished that saves under `from` at the same
     *  place under `to`. */
    follow?: (from: string, to: string) => void;
    /** Calls `listener` each time the save folder may have changed; gives
     *  what stops it. Without it, where results were before is never
     *  noted, and stopping the folder leaves the save folder as it is. */
    watch?: (listener: () => void) => () => void;
    /** Where results go once the folder is stopped, when the place they
     *  went before is unknown or gone: the Downloads folder. */
    fallback?: string;
  };
  /** Told as the copy of a move goes on, entry by entry. */
  copying?: (entries: number) => void;
  /** The bytes free on the disk `dir` is on, or null where that can't be
   *  told: a move is refused where its copy can't fit. */
  space?: (dir: string) => Promise<number | null>;
  /** Moves a folder to the Trash: where a moved folder was, once the
   *  person says so. Without it, that is refused. */
  trash?: (dir: string) => Promise<void>;
  /** Told what `view` gives each time it changes. */
  tell?: (view: FolderView) => void;
  /** How a folder moved on its disk is looked for at start. */
  find?: FindOptions;
  /** This Mac's id, to tell a folder this Mac used from another Mac's
   *  when it is looked inside. */
  macId?: () => Promise<string>;
  /** scrypt's cost for the password; for tests, which have no time for
   *  the real one. */
  keyCost?: number;
  /** What this Mac still needs, worked out afresh (./stillNeeded.ts),
   *  with the scripts the folder holds that stay off here. */
  stillNeeded?: () => Promise<StillNeededGathered>;
  log?: (line: string) => void;
}

/** A mark read from the note, as untrusted. */
function readMark(raw: unknown): FolderMark | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { v, mark } = raw as Record<string, unknown>;
  if (v !== 1 || typeof mark !== 'object' || mark === null) return null;
  const { path: at, id, device, inode } = mark as Record<string, unknown>;
  if (
    typeof at !== 'string' ||
    !path.isAbsolute(at) ||
    at.length > 4096 ||
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 200 ||
    typeof device !== 'string' ||
    !/^\d{1,40}$/.test(device) ||
    typeof inode !== 'string' ||
    !/^\d{1,40}$/.test(inode)
  ) {
    return null;
  }
  return { path: at, id, device, inode };
}

/** This Mac's note of where results were saved before, as untrusted. */
function readResultsBefore(raw: unknown): ResultsBefore | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { v, id, dir } = raw as Record<string, unknown>;
  if (
    v !== 1 ||
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 200 ||
    typeof dir !== 'string' ||
    !path.isAbsolute(dir) ||
    dir.length > 4096 ||
    dir.includes('\u0000')
  ) {
    return null;
  }
  return { id, dir };
}

/** Where results were saved before the save folder was set inside the
 *  folder with `id`. */
interface ResultsBefore {
  id: string;
  dir: string;
}

/** Whether `dir` is `root` or inside it, links followed where they can
 *  be: a place not made yet is judged as written. */
async function isWithin(dir: string, root: string): Promise<boolean> {
  if (!path.isAbsolute(dir)) return false;
  const [real, top] = await Promise.all([
    realpath(dir).catch(() => path.resolve(dir)),
    realpath(root).catch(() => path.resolve(root)),
  ]);
  const within = path.relative(top, real);
  return !within.startsWith('..') && !path.isAbsolute(within);
}

/** A save folder inside the folder being moved: its real place, its path
 *  within the folder, the same in the copy, and whether it is there yet. */
interface SaveInside {
  inOld: string;
  /** As the setting names it, which work not yet finished holds. */
  asSet: string;
  within: string;
  there: boolean;
  /** The folder's own part, by its real place: never copied as found,
   *  nor brought over again, even when results are saved around it. */
  support: string;
}

/** What a move's copy took as found within the save folder, by paths
 *  within it. */
function looseWithin(copy: Copied, within: string): string[] {
  const inside: string[] = [];
  for (const file of copy.loose) {
    const rel = path.relative(within, file);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    inside.push(rel);
  }
  return inside;
}

/** An error whose message is one of the folder's own refusals. */
const refused = (message: string) => new Error(message);

export class OfflaneFolderService {
  readonly #deps: FolderServiceDeps;
  #session: FolderSession | null = null;
  #unlisten: (() => void) | null = null;
  /** What the person should know of where the folder in use is. */
  #notes: PickNote[] = [];
  /** Changes to the folder, one at a time. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Set while a move is under way, from just after what waits is saved
   *  until it is over: where the folder is and goes, and how it stood as
   *  the move began, which is what is told meanwhile. The folder can't be
   *  let go of from elsewhere then. */
  #moving: { from: string; to: string; view: FolderView } | null = null;
  /** How a moved folder stood before its move, said of its new session
   *  until that session has looked at the folder for itself. */
  #carried: { session: FolderSession; view: FolderView } | null = null;
  /** The session being let go of, from the first step: a move that would
   *  bring it back into use is refused from then on. */
  #lettingGo: FolderSession | null = null;
  #quitting = false;
  #last = '';
  /** Where the folder was before its last move, left whole there, until
   *  the person puts it in the Trash or keeps it. */
  #old: FolderMark | null = null;
  /** Where results were saved before the save folder was set inside the
   *  folder in use, until the folder is stopped or they go elsewhere. */
  #resultsBefore: ResultsBefore | null = null;
  /** The save folder as it was last seen, to know where results were
   *  before a change. */
  #saveSeen: string | null = null;
  /** Changes to the note of where results were before, one at a time. */
  #noting: Promise<void> = Promise.resolve();
  /** Where results would go if the folder in use stopped now, as last
   *  worked out for that session; null before it has been. */
  #goBack: { session: FolderSession; to: ResultsGoBack | null } | null = null;
  /** Counts the times that is asked, so only the newest answer is kept. */
  #goBackAsked = 0;

  constructor(deps: FolderServiceDeps) {
    if (typeof deps.notes !== 'string' || !path.isAbsolute(deps.notes)) {
      throw new Error('The folder for notes must be given.');
    }
    this.#deps = deps;
    this.#saveSeen = this.#saveNow();
    deps.saveFolder?.watch?.(() => this.#saveChanged());
  }

  /** How the folder in use stands. */
  view(): FolderView {
    const session = this.#session;
    const moving = this.#moving;
    // Until the move is over, the folder being moved is the one in use, as
    // it stood: never none between one session ending and the next, nor a
    // new session's first state before it has looked at its folder.
    if (moving) {
      return { ...moving.view, moving: { from: moving.from, to: moving.to } };
    }
    if (!session) {
      return {
        path: null,
        state: 'none',
        words: FOLDER_STATE_WORDS.none,
        private: 'no-password',
        privateWords: PRIVATE_WORDS['no-password'],
        savedAt: null,
        waiting: 0,
        newer: 0,
        damaged: 0,
        newerIn: [],
        damagedIn: [],
        missingIn: [],
        notes: [],
        moving: null,
      };
    }
    const status = session.status();
    const carried = this.#carried;
    if (carried?.session === session) {
      if (status.state === 'none') {
        const { old: _was, ...rest } = carried.view;
        return {
          ...rest,
          path: session.root,
          notes: [...this.#notes],
          ...(this.#old ? { old: this.#old.path } : {}),
        };
      }
      this.#carried = null;
    }
    const needs = folderNeeds({
      version: status.version ?? null,
      needsOfflane: status.needsOfflane ?? null,
      newer: status.newer,
      whole: status.state === 'newer',
      appVersion: this.#deps.writtenBy,
    });
    return {
      path: session.root,
      state: status.state,
      words: FOLDER_STATE_WORDS[status.state],
      private: status.private,
      privateWords: PRIVATE_WORDS[status.private],
      savedAt: status.savedAt,
      waiting: status.waiting,
      newer: status.newer,
      damaged: status.damaged,
      newerIn: [...status.newerIn],
      damagedIn: [...status.damagedIn],
      missingIn: [...status.missingIn],
      notes: [...this.#notes],
      moving: null,
      ...(this.#old ? { old: this.#old.path } : {}),
      ...(status.version === undefined ? {} : { version: status.version }),
      ...(needs ? { needs } : {}),
      ...(status.opening
        ? {
            opening: {
              clash: status.opening.clash,
              setUpLike: status.opening.setUpLike,
              left: [...status.opening.left],
              short: status.opening.short.map((each) => ({ ...each })),
              ...(shortWords(status.opening.short) === null
                ? {}
                : {
                    shortWords: shortWords(status.opening.short) as string,
                  }),
            },
          }
        : {}),
      ...(status.migration && {
        migration: {
          ...status.migration,
          words: MIGRATION_WORDS[status.migration.state],
        },
      }),
      ...(status.before && { before: { ...status.before } }),
      resultsGoBackTo:
        this.#goBack?.session === session && this.#goBack.to
          ? { ...this.#goBack.to }
          : null,
    };
  }

  /**
   * Starts using the folder this Mac used last, if there is one: where it
   * was, or where it was renamed or moved to on its disk. Never awaited on
   * the way to showing the launcher or a window, as the folder may be on a
   * slow or sleeping disk.
   */
  start(): Promise<void> {
    return this.#serial(async () => {
      if (this.#session || this.#quitting) return;
      await this.#clearMoving();
      const text = await readNote(
        this.#deps.notes,
        CHOSEN_FILE,
        MAX_CHOSEN_BYTES,
      );
      let mark: FolderMark | null = null;
      try {
        mark = text === null ? null : readMark(JSON.parse(text));
      } catch {
        mark = null;
      }
      if (!mark) {
        if (text !== null)
          this.#log('This Mac’s note of its folder isn’t whole.');
        // Nor is the place it was moved from offered with no folder in use,
        // nor where results were before given back.
        await removeNote(this.#deps.notes, OLD_FILE).catch(() => {});
        await removeNote(this.#deps.notes, RESULTS_BEFORE_FILE).catch(() => {});
        this.#tell();
        return;
      }
      this.#old = await this.#readOld(mark.id);
      this.#resultsBefore = await this.#readResultsBefore(mark.id);
      const found = await findFolder(mark, this.#findOptions()).catch(
        () => null,
      );
      let root = mark.path;
      if (found && found !== mark.path) {
        // Renamed or moved on its disk: its new place is noted, so it is
        // found at once next time.
        try {
          const moved = await markFolder(found, mark.id);
          await this.#keepMark(moved);
          root = moved.path;
        } catch {
          root = found;
        }
      }
      // Not found: used where it was all the same, as the folder's owner
      // says it is away and looks again from time to time. A folder there
      // with another id is never taken for it.
      await this.#use(root, mark.id);
    });
  }

  /**
   * Chooses the Offlane folder, when none is in use. Without `use`, only
   * says what can be done with the picked folder, and nothing is made or
   * changed: for one that is an Offlane folder already, what it holds.
   * With it, does that, which must be what would be done now. `opening`,
   * for an Offlane folder already, says what the person chose for it: it
   * is then named as this Mac's, its password, if given, is tried first,
   * and each part is taken in by that choice.
   */
  choose(
    picked: string,
    use?: FolderUse,
    opening?: FolderOpen,
  ): Promise<FolderChosen> {
    return this.#serial(async () => {
      // Asked for as Offlane quits: nothing is opened that would go on
      // writing after the quit.
      if (this.#quitting) throw refused(FOLDER_REFUSALS.notNow);
      if (this.#session) throw refused(FOLDER_REFUSALS.inUse);
      if (opening !== undefined && !isClashChoice(opening.clash)) {
        throw refused(FOLDER_REFUSALS.notOpen);
      }
      const pick = await this.#judge(picked);
      if (use === undefined) {
        if (pick.use !== 'open') return { done: false, pick };
        const inside = await lookInside(pick.path, {
          appVersion: this.#deps.writtenBy,
          ...(this.#deps.macId && { macId: this.#deps.macId }),
        }).catch(() => null);
        return { done: false, pick: inside ? { ...pick, inside } : pick };
      }
      if (use !== pick.use) throw refused(FOLDER_REFUSALS.changed);
      if (opening !== undefined && pick.use !== 'open') {
        throw refused(FOLDER_REFUSALS.notOpen);
      }
      if (pick.use !== 'open') await this.#make(pick.path);
      // A choice noted for an earlier opening is never carried out on this
      // one, which has a choice of its own or none.
      await forgetOpening(this.#deps.notes).catch(() => {});
      // Nor is where results were before an earlier folder's given back.
      await this.#forgetResultsBefore();
      // A wrong password changes nothing: tried before the folder is used.
      const kept =
        opening?.password === undefined
          ? false
          : await this.#typePassword(pick.path, opening.password);
      try {
        const check = await checkFolder(pick.path);
        if (check.state !== 'ready') throw new Error('Not ready.');
        const mark = await markFolder(pick.path, check.id);
        await this.#keepMark(mark);
        await this.#use(
          mark.path,
          check.id,
          opening && {
            clash: opening.clash,
            setUpLike: opening.setUpLike === true,
          },
        );
      } catch {
        // Nothing is left noted for a folder that couldn't be used, so the
        // next start doesn't try it again; a folder made just now stays, as
        // choosing it again uses it.
        await removeNote(this.#deps.notes, CHOSEN_FILE).catch(() => {});
        // Nor its key, if it was kept only now.
        if (kept) await this.#deps.macKey.forget().catch(() => {});
        throw refused(FOLDER_REFUSALS.notNow);
      }
      return { done: true, view: this.view() };
    });
  }

  /**
   * The folder names another Mac, and the person said to use it here.
   * With `opening`, what they chose where this Mac and the folder differ:
   * each part is then taken in by that choice, after a snapshot. Without
   * it, this Mac's working copy is compared with the folder as at any
   * start.
   */
  useHere(opening?: Omit<FolderOpen, 'password'>): Promise<FolderView> {
    return this.#serial(async () => {
      const session = this.#need();
      if (opening !== undefined && !isClashChoice(opening.clash)) {
        throw refused(FOLDER_REFUSALS.notOpen);
      }
      if (session.status().state !== 'elsewhere') {
        throw refused(FOLDER_REFUSALS.notElsewhere);
      }
      if (opening) {
        try {
          await session.beginOpening({
            clash: opening.clash,
            setUpLike: opening.setUpLike === true,
          });
        } catch {
          throw refused(FOLDER_REFUSALS.notNow);
        }
      }
      await session.useHere();
      return this.view();
    });
  }

  /**
   * Sets the folder's password. A folder without one gets a new key, which
   * locks everything private from now on; one that has one is locked again
   * with the new password. That needs its key: kept on this Mac, which is
   * how a forgotten password is put right on a Mac where it was typed
   * before, or opened with `current`, the password it has now, which is
   * then kept here as typing it would. `current` is checked whenever it is
   * given. Nothing else in the folder changes, so every Mac that keeps the
   * key goes on opening what is locked.
   */
  setPassword(password: string, current?: string): Promise<FolderPasswordSet> {
    return this.#serial(async () => {
      const session = this.#need();
      const problem = folderPasswordProblem(password);
      if (problem) throw refused(problem);
      const state = session.status().state;
      // Only the Mac using the folder writes it: another Mac's must be
      // used here first, even to put a forgotten password right.
      if (state === 'elsewhere') throw refused(FOLDER_REFUSALS.useHereFirst);
      if (state !== 'ready' && state !== 'locked') {
        throw refused(FOLDER_REFUSALS.notNow);
      }
      const own = await session.folderFile();
      if (!own || own.id !== session.folderId) {
        throw refused(FOLDER_REFUSALS.notNow);
      }
      let key: Buffer;
      if (own.keyLock === undefined || own.keyLock === null) {
        key = makeFolderKey();
      } else {
        const kept = await this.#deps.macKey.read(own.id);
        const keeps = kept !== null && keyFitsLock(kept, own.keyLock);
        if (current === undefined) {
          if (!kept || !keeps) throw refused(FOLDER_REFUSALS.typeCurrent);
          key = kept;
        } else {
          if (typeof current !== 'string' || current.length === 0) {
            throw refused(FOLDER_KEY_PROBLEMS.password);
          }
          const opened = await unlockFolderKey(own.keyLock, current, own.id);
          if (!opened.ok) throw refused(FOLDER_KEY_PROBLEMS[opened.problem]);
          key = opened.key;
          if (!keeps) {
            // Let go of while the password was tried, as by Erase All: its
            // key is forgotten, and keeping it now would leave it behind.
            if (this.#session !== session)
              throw refused(FOLDER_REFUSALS.notSet);
            try {
              await this.#deps.macKey.keep(own.id, key);
            } catch {
              throw refused(FOLDER_REFUSALS.notSet);
            }
            // What is private is saved from now, as after typing it.
            await session.keyChanged().catch(() => {});
          }
        }
      }
      // Its lock is written only to a folder this Mac is saving to.
      if (session.status().state !== 'ready') {
        throw refused(FOLDER_REFUSALS.notNow);
      }
      const lock = await lockFolderKey(
        key,
        password,
        own.id,
        this.#deps.keyCost,
      );
      // Let go of while the key was being locked, as by Erase All: its key
      // is forgotten, and keeping it now would leave it behind.
      if (this.#session !== session) throw refused(FOLDER_REFUSALS.notSet);
      try {
        // Kept here first: a key the folder doesn't hold is never used,
        // while a lock written without the key kept would lock this Mac
        // out of what it just locked.
        await this.#deps.macKey.keep(own.id, key);
        await session.setKeyLock({ ...lock });
      } catch {
        throw refused(FOLDER_REFUSALS.notSet);
      } finally {
        await session.keyChanged().catch(() => {});
      }
      return { view: this.view(), note: FORGOTTEN_PASSWORD_NOTE };
    });
  }

  /** Opens the folder's key with its password, and keeps it on this Mac,
   *  so what is private is saved here from now. */
  unlock(password: string): Promise<FolderView> {
    return this.#serial(async () => {
      const session = this.#need();
      if (typeof password !== 'string' || password.length === 0) {
        throw refused(FOLDER_KEY_PROBLEMS.password);
      }
      const own = await session.folderFile();
      if (!own || own.id !== session.folderId) {
        throw refused(FOLDER_REFUSALS.notNow);
      }
      if (own.keyLock === undefined || own.keyLock === null) {
        throw refused(FOLDER_KEY_PROBLEMS.none);
      }
      const opened = await unlockFolderKey(own.keyLock, password, own.id);
      if (!opened.ok) throw refused(FOLDER_KEY_PROBLEMS[opened.problem]);
      // Let go of while the password was tried, as by Erase All: its key
      // is forgotten, and keeping it now would leave it behind.
      if (this.#session !== session) throw refused(FOLDER_REFUSALS.notNow);
      try {
        await this.#deps.macKey.keep(own.id, opened.key);
      } catch {
        throw refused(FOLDER_REFUSALS.notSet);
      }
      await session.keyChanged();
      return this.view();
    });
  }

  /**
   * One page of what this Mac still needs, worked out afresh: shown after
   * a folder another Mac used is opened here, and whenever it is asked for
   * again, so what was done drops off. Nothing on it is done until the
   * person presses its button. Needs no folder in use, as it says what this
   * Mac lacks; and isn't done in turn, as it changes nothing.
   */
  async stillNeeded(cursor?: string, limit?: number): Promise<StillNeededPage> {
    // The method checks the cursor; one that isn't sound starts afresh.
    const start = readStillNeededCursor(cursor) ?? 0;
    let gathered: StillNeededGathered = { items: [] };
    try {
      gathered = (await this.#deps.stillNeeded?.()) ?? gathered;
    } catch {
      throw refused(FOLDER_REFUSALS.notNow);
    }
    return stillNeededPage(gathered.items, start, limit, gathered.scriptsOff);
  }

  /** Try Again: makes again an update of the folder that failed, or whose
   *  copy from before was put back. */
  updateAgain(): Promise<FolderView> {
    return this.#serial(async () => {
      const session = this.#needNow();
      const migration = session.status().migration;
      if (!migration || migration.state === 'running') {
        throw refused(FOLDER_REFUSALS.notUpdating);
      }
      await session.updateAgain();
      return this.view();
    });
  }

  /**
   * Put Back: the copy of the folder from before its last update, which
   * this Mac keeps for 30 days, takes the place of what it holds now; that
   * is kept on this Mac too. The folder isn't updated again until Try
   * Again, and Offlane carries on with what is on this Mac meanwhile.
   */
  putBack(): Promise<FolderView> {
    return this.#serial(async () => {
      const session = this.#needNow();
      if (!session.status().before) throw refused(FOLDER_REFUSALS.noCopy);
      if (!(await session.putBack())) {
        throw refused(FOLDER_REFUSALS.notPutBack);
      }
      return this.view();
    });
  }

  /** Saves everything waiting, now. */
  async saveNow(): Promise<FolderView> {
    await this.#needNow().saveNow();
    return this.view();
  }

  /** Check Folder: compares this Mac, the folder and the lists, puts right
   *  what it can, and says what it found. */
  async check(): Promise<FolderChecked> {
    const session = this.#needNow();
    let report;
    try {
      report = await session.check();
    } catch {
      throw refused(FOLDER_REFUSALS.notNow);
    }
    return {
      view: this.view(),
      takenIn: report.takenIn,
      listsPutRight: report.listsPutRight,
    };
  }

  /**
   * Moves the folder to a new place: it is copied whole, every file is
   * compared with its copy, and only then is the copy used. The folder
   * where it was is left as it was, for the person to put in the Trash.
   * A save folder inside it moves with it, and what was saved there while
   * it was copied is copied too. Meanwhile the folder is told as it stood,
   * marked as being moved. Without `use`, only says what can be done with
   * the place picked. Refused before anything is copied where the copy
   * can't fit, and for a folder another Mac uses, as the two would part.
   * Once moved, where it was is offered to be put in the Trash.
   */
  move(picked: string, use?: FolderUse): Promise<FolderChosen> {
    return this.#serial(async () => {
      const session = this.#need();
      const pick = await this.#judge(picked);
      if (pick.use === 'open') {
        throw refused(
          pick.path === session.root
            ? FOLDER_REFUSALS.sameForMove
            : FOLDER_REFUSALS.openForMove,
        );
      }
      if (use === undefined) return { done: false, pick };
      if (use !== pick.use) throw refused(FOLDER_REFUSALS.changed);
      const state = session.status().state;
      if (state === 'away' || state === 'refused' || state === 'none') {
        throw refused(FOLDER_REFUSALS.notNow);
      }
      if (state === 'elsewhere') {
        throw refused(FOLDER_REFUSALS.elsewhereForMove);
      }
      // An update converting it would go on writing in the old place.
      if (state === 'migrating') throw refused(FOLDER_REFUSALS.busy);
      const old = session.root;
      const id = session.folderId;
      await this.#roomFor(old, pick.path);
      // Where it is, by its numbers on its disk, so only this same folder
      // is ever offered to be put in the Trash once it is moved.
      const was = await markFolder(old, id).catch(() => null);
      // What waits is saved first, so the copy holds it.
      await session.saveNow().catch(() => {});
      // Let go of meanwhile, as by Erase All, or Offlane is quitting: the
      // move would bring the folder back into use. From here on, with
      // nothing awaited in between, it can't be let go of until the move
      // is over.
      if (this.#session !== session || this.#lettingGo === session) {
        throw refused(FOLDER_REFUSALS.none);
      }
      if (this.#quitting) throw refused(FOLDER_REFUSALS.notNow);
      const before = { ...this.view(), moving: null };
      this.#moving = { from: old, to: pick.path, view: before };
      this.#tell();
      // Noted first, so a copy a stop left half made is cleared away at
      // the next start: it holds everything the folder does.
      const beside = path.dirname(pick.path);
      await writeNote(
        this.#deps.notes,
        MOVING_FILE,
        `${JSON.stringify({ v: 1, dir: beside })}\n`,
      ).catch(() => {});
      let now = old;
      let moved: FolderResults | undefined;
      let release: (() => void) | null = null;
      let copy: Copied | null = null;
      try {
        // Where results are saved, if inside the folder: there, inside the
        // copy, from the switch on.
        const results = await this.#resultsInside(old);
        // Nothing new starts saving in it until the switch, and what is
        // under way ends first: what a run fixed as it started would go on
        // saving where the folder was.
        if (results) release = await this.#hold();
        await this.#end(session);
        let copied = false;
        let marked = false;
        try {
          // Where results are saved is copied as found: a result finishing
          // meanwhile is no failure, and the passes below bring it over.
          copy = await copyFolder(old, pick.path, {
            stopped: () => this.#quitting,
            loose: results ? [path.join(old, results.within)] : [],
            strict: [path.join(old, SUPPORT)],
            progress: this.#deps.copying,
          });
          copied = true;
          const check = await checkFolder(pick.path);
          if (check.state !== 'ready' || check.id !== id) {
            throw new Error('Not the folder.');
          }
          // A result finished while the folder was copied is copied too,
          // so nothing saved meanwhile is left behind.
          if (results?.there) {
            await catchUp(
              results.inOld,
              path.join(pick.path, results.within),
              looseWithin(copy, results.within),
              [results.support],
            );
          }
          const mark = await markFolder(pick.path, id);
          await this.#keepMark(mark);
          marked = true;
          // Told as it stood until the copy has been looked at, never as
          // if there were no folder.
          await this.#use(mark.path, id);
          if (this.#session) {
            this.#carried = { session: this.#session, view: before };
          }
          now = mark.path;
        } catch (error) {
          this.#log(
            `The folder couldn’t be moved: ${error instanceof Error ? error.name : 'unknown'}.`,
          );
          // A session made for the copy before the move failed is ended
          // first: the old folder's is the one to use.
          if (this.#session) {
            await this.#end(this.#session).catch(() =>
              this.#log('The copy’s session couldn’t be ended.'),
            );
          }
          // The copy is this move's own, so it goes, and the folder stays
          // where it was, noted as it was.
          if (copied) {
            await rm(pick.path, { recursive: true, force: true }).catch(
              () => {},
            );
          }
          if (marked) {
            await markFolder(old, id)
              .then((mark) => this.#keepMark(mark))
              .catch(() =>
                this.#log('The folder’s old place couldn’t be noted.'),
              );
          }
          if (!this.#quitting) {
            await this.#use(old, id).catch(() =>
              this.#log('The folder couldn’t be used again.'),
            );
          }
          throw refused(
            wasFull(error) ? FOLDER_REFUSALS.noSpace : FOLDER_REFUSALS.notMoved,
          );
        }
        moved = await this.#moveResults(results, now, copy);
        // Where it was is offered to be put in the Trash from now on, in
        // place of any earlier move's, which is left as it is.
        await this.#keepOld(was);
      } finally {
        release?.();
        this.#moving = null;
        await removeNote(this.#deps.notes, MOVING_FILE).catch(() => {});
        this.#tell();
      }
      return { done: true, view: this.view(), old, results: moved };
    });
  }

  /**
   * Stops using the folder: scripts are copied back out of it, what waits
   * is saved, and this Mac forgets the folder and its key. The folder stays
   * as it is, and this Mac keeps its working copy. Results saved inside it
   * go back to where they were saved before, or to the Downloads folder
   * where that is unknown or gone.
   */
  stop(): Promise<FolderView> {
    return this.#serial(async () => {
      this.#need();
      try {
        // Letting the folder go gives results their old place back.
        await this.#deps.inUse.stopUsing();
      } catch (error) {
        throw refused(
          error instanceof ScriptsNotMoved
            ? FOLDER_REFUSALS.scriptsNotCopied
            : FOLDER_REFUSALS.notStopped,
        );
      }
      return this.view();
    });
  }

  /**
   * Puts where the folder was before its last move in the Trash, as the
   * person said to. Only that same folder goes, by its numbers on its disk
   * and its id: one renamed, replaced or gone since is left alone and no
   * longer offered. Never while results are still saved in it, nor the
   * folder in use.
   */
  trashOld(): Promise<FolderOldDone> {
    return this.#serial(async () => {
      const session = this.#need();
      const old = this.#old;
      if (!old) throw refused(FOLDER_REFUSALS.noOld);
      // While the folder in use can't be reached, the old one may be the
      // only copy there is: it stays, and is offered again once it's back.
      const state = session.status().state;
      if (state === 'away' || state === 'refused') {
        throw refused(FOLDER_REFUSALS.notNow);
      }
      const inUse = await this.#isInUse(session.root, old);
      if (inUse === null) throw refused(FOLDER_REFUSALS.notNow);
      // Results that couldn't be moved with the folder are still saved
      // there: the person chooses another place first.
      if (await this.#resultsInside(old.path)) {
        throw refused(FOLDER_REFUSALS.oldHoldsResults);
      }
      if (inUse || !(await isMarked(old.path, old))) {
        await this.#forgetOld();
        throw refused(FOLDER_REFUSALS.oldChanged);
      }
      const trash = this.#deps.trash;
      if (!trash) throw refused(FOLDER_REFUSALS.notTrashed);
      try {
        await trash(old.path);
      } catch {
        throw refused(FOLDER_REFUSALS.notTrashed);
      }
      await this.#forgetOld();
      return { view: this.view(), note: OLD_NOTES.trashed };
    });
  }

  /** Leaves where the folder was before its last move as it is, and no
   *  longer offers it for the Trash. */
  keepOld(): Promise<FolderOldDone> {
    return this.#serial(async () => {
      this.#need();
      if (!this.#old) throw refused(FOLDER_REFUSALS.noOld);
      await this.#forgetOld();
      return { view: this.view(), note: OLD_NOTES.kept };
    });
  }

  /** As Offlane quits: what waits is saved for at most `budget` ms, and
   *  nothing is written after. This Mac keeps its note of the folder. */
  async quit(budget = QUIT_SAVE_MS): Promise<void> {
    this.#quitting = true;
    await this.#session?.stop(budget);
  }

  // ---- Within

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => {});
    return next;
  }

  #need(): FolderSession {
    if (!this.#session) throw refused(FOLDER_REFUSALS.none);
    return this.#session;
  }

  /** For what isn't done in turn: a move under way is said to be one. */
  #needNow(): FolderSession {
    if (this.#moving) throw refused(FOLDER_REFUSALS.moving);
    return this.#need();
  }

  /**
   * Where the save folder is within the folder at `root`, if it is inside
   * it: its real place, and its path within, which is the same in the copy.
   */
  async #resultsInside(root: string): Promise<SaveInside | null> {
    const saveFolder = this.#deps.saveFolder;
    if (!saveFolder) return null;
    let dir: string;
    try {
      dir = saveFolder.get();
    } catch {
      return null;
    }
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
    // One not made yet moves all the same, with nothing in it to copy.
    const [found, top] = await Promise.all([
      realpath(dir).catch(() => null),
      realpath(root).catch(() => path.resolve(root)),
    ]);
    const real = found ?? path.resolve(dir);
    const within = path.relative(top, real);
    if (within.startsWith('..') || path.isAbsolute(within)) return null;
    return {
      inOld: real,
      asSet: dir,
      within,
      there: found !== null,
      support: path.join(top, SUPPORT),
    };
  }

  /**
   * Points the save folder at the same place inside the moved folder, then
   * copies what was saved in the old place since the last pass, so a result
   * finished as the switch was made is there too. A save folder outside the
   * folder is left as it is.
   */
  async #moveResults(
    results: SaveInside | null,
    now: string,
    copy: Copied | null,
  ): Promise<FolderResults | undefined> {
    const saveFolder = this.#deps.saveFolder;
    if (!saveFolder) return undefined;
    if (!results) {
      let dir = '';
      try {
        dir = saveFolder.get();
      } catch {
        // Said as it was: nothing changed it.
      }
      return { path: dir, moved: false, note: RESULTS_NOTES.stayed };
    }
    const there = path.join(now, results.within);
    try {
      await saveFolder.set(there);
    } catch {
      this.#log('The save folder couldn’t be moved with the folder.');
      return {
        path: results.inOld,
        moved: false,
        note: RESULTS_NOTES.notMoved,
      };
    }
    // Work not yet finished saves in the new place from now on; then what
    // was saved in the old one meanwhile is copied over, and what finished
    // there is shown where its copy is.
    this.#follow(results, there);
    if (results.there || (await realpath(results.inOld).catch(() => null))) {
      await catchUp(
        results.inOld,
        there,
        copy ? looseWithin(copy, results.within) : [],
        [results.support],
      ).catch(() =>
        this.#log('What was saved during the move couldn’t all be copied.'),
      );
    }
    this.#follow(results, there);
    return { path: there, moved: true, note: RESULTS_NOTES.moved };
  }

  /** The save folder now, or null where it can't be told. */
  #saveNow(): string | null {
    try {
      const dir = this.#deps.saveFolder?.get();
      return typeof dir === 'string' ? dir : null;
    } catch {
      return null;
    }
  }

  /**
   * The save folder may have changed. Set from outside the folder in use
   * to inside it, where it was is noted, to be given back when the folder
   * is stopped; set outside it, by the person, nothing is to be given back.
   * A move's own switch to the same place in the copy changes nothing.
   */
  #saveChanged(): void {
    const was = this.#saveSeen;
    const now = this.#saveNow();
    this.#saveSeen = now;
    if (now === was || this.#moving) return;
    const session = this.#session;
    if (!session || now === null) return;
    const root = session.root;
    this.#noting = this.#noting
      .then(async () => {
        const inside = await isWithin(now, root);
        if (this.#session !== session || this.#moving) return;
        if (!inside) {
          await this.#forgetResultsBefore();
          return;
        }
        if (
          was === null ||
          !path.isAbsolute(was) ||
          was.includes('\u0000') ||
          (await isWithin(was, root))
        ) {
          return;
        }
        // Let go of meanwhile: nothing is noted for a folder not in use.
        if (this.#session !== session) return;
        const before = { id: session.folderId, dir: was };
        this.#resultsBefore = before;
        await writeNote(
          this.#deps.notes,
          RESULTS_BEFORE_FILE,
          `${JSON.stringify({ v: 1, ...before })}\n`,
        );
      })
      .catch(() =>
        this.#log('Where results were saved before couldn’t be noted.'),
      )
      .finally(() => this.#lookWhereBack());
  }

  /** No longer gives back where results were saved before. */
  async #forgetResultsBefore(): Promise<void> {
    this.#resultsBefore = null;
    await removeNote(this.#deps.notes, RESULTS_BEFORE_FILE).catch(() =>
      this.#log('The note of where results were saved couldn’t be removed.'),
    );
  }

  /** This Mac's note of where results were saved before the save folder
   *  was set inside the folder with `id`; null, and the note gone, where it
   *  is for another folder or isn't whole. */
  async #readResultsBefore(id: string): Promise<ResultsBefore | null> {
    const text = await readNote(
      this.#deps.notes,
      RESULTS_BEFORE_FILE,
      MAX_CHOSEN_BYTES,
    );
    if (text === null) return null;
    let before: ResultsBefore | null = null;
    try {
      before = readResultsBefore(JSON.parse(text));
    } catch {
      before = null;
    }
    if (before && before.id === id) return before;
    await removeNote(this.#deps.notes, RESULTS_BEFORE_FILE).catch(() => {});
    return null;
  }

  /**
   * Once the folder at `root` is stopped, results saved inside it go back
   * to `before`, where they were saved until the save folder was set
   * inside it, if that is still a folder of the person's own outside it;
   * otherwise to the Downloads folder. A save folder outside it is left as
   * the person set it.
   */
  async #giveResultsBack(root: string, before: string | null): Promise<void> {
    const saveFolder = this.#deps.saveFolder;
    const to = await this.#resultsBackTo(root, before);
    if (!saveFolder || to === null) return;
    try {
      await saveFolder.set(to.path);
    } catch {
      this.#log('Results couldn’t be given back their place.');
    }
  }

  /**
   * Where results go once the folder at `root` is stopped, as
   * #giveResultsBack decides it: back to `before` if that is still a folder
   * of the person's own outside it, otherwise to the Downloads folder.
   * Null when the save folder isn't inside it, or where it would go can't
   * be told: then nothing changes.
   */
  async #resultsBackTo(
    root: string,
    before: string | null,
  ): Promise<ResultsGoBack | null> {
    const saveFolder = this.#deps.saveFolder;
    const now = this.#saveNow();
    if (!saveFolder || now === null || !(await isWithin(now, root))) {
      return null;
    }
    const usable = async (dir: string) => {
      if (await isWithin(dir, root)) return false;
      const found = await stat(dir).catch(() => null);
      return (
        found !== null &&
        found.isDirectory() &&
        found.uid === this.#deps.pick.uid
      );
    };
    const fallback = saveFolder.fallback;
    if (before !== null && (await usable(before))) {
      return { path: before, kind: 'before' };
    }
    return fallback !== undefined && path.isAbsolute(fallback)
      ? { path: fallback, kind: 'downloads' }
      : null;
  }

  /**
   * Works out again where results would go if the folder in use stopped
   * now, for `view` to say, and tells a face if that changed. Asked as the
   * save folder changes and whenever the view does; only the newest answer
   * is kept, and only for the session it was asked for.
   */
  #lookWhereBack(): void {
    const session = this.#session;
    const asked = ++this.#goBackAsked;
    if (!session) {
      this.#goBack = null;
      return;
    }
    void this.#noting
      .then(async () => {
        const before =
          this.#resultsBefore?.id === session.folderId
            ? this.#resultsBefore.dir
            : null;
        const to = await this.#resultsBackTo(session.root, before);
        if (asked !== this.#goBackAsked || this.#session !== session) return;
        const was = this.#goBack?.session === session ? this.#goBack.to : null;
        this.#goBack = { session, to };
        if (JSON.stringify(was) !== JSON.stringify(to)) this.#tell();
      })
      .catch(() =>
        this.#log('Where results would go back to couldn’t be worked out.'),
      );
  }

  /** Holds back work that saves results, if there is a way to. */
  async #hold(): Promise<(() => void) | null> {
    try {
      return (await this.#deps.saveFolder?.hold?.()) ?? null;
    } catch {
      this.#log('Work saving results couldn’t be held for the move.');
      return null;
    }
  }

  /** Points work not yet finished at the save folder's new place, under
   *  each name its old place had. */
  #follow(results: SaveInside, there: string): void {
    const follow = this.#deps.saveFolder?.follow;
    if (!follow) return;
    for (const from of new Set([results.asSet, results.inOld])) {
      try {
        follow(from, there);
      } catch {
        this.#log('Work saving results couldn’t be pointed at the new place.');
      }
    }
  }

  /**
   * Refuses a move whose copy can't fit where it goes: the files in the
   * folder, and some room besides. Where either can't be told, the move
   * goes on, and a disk that fills is still refused as the copy is made.
   */
  async #roomFor(root: string, to: string): Promise<void> {
    const measure = this.#deps.space ?? freeBytes;
    const [needed, free] = await Promise.all([
      folderBytes(root),
      measure(path.dirname(to)).catch(() => null),
    ]);
    if (needed === null || free === null) return;
    if (free < needed + MOVE_SPARE_BYTES) {
      throw refused(FOLDER_REFUSALS.noSpace);
    }
  }

  /** Whether `old` is the folder in use at `root`, the same folder on the
   *  same disk whatever its path, or holds it: the person may have put the
   *  moved folder inside the old one since. Null where that can't be told,
   *  as when the folder in use can't be reached. */
  async #isInUse(root: string, old: FolderMark): Promise<boolean | null> {
    try {
      const real = await realpath(root);
      const info = await lstat(real, { bigint: true });
      if (
        info.dev.toString() === old.device &&
        info.ino.toString() === old.inode
      ) {
        return true;
      }
      const rel = path.relative(await realpath(old.path), real);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    } catch {
      // The old place gone is said by its own check; the folder in use
      // gone means nothing can be told.
      return await realpath(root).then(
        () => true,
        () => null,
      );
    }
  }

  /** Notes where the folder was before a move, to offer it for the Trash. */
  async #keepOld(was: FolderMark | null): Promise<void> {
    if (!was) {
      await this.#forgetOld();
      return;
    }
    this.#old = was;
    await writeNote(
      this.#deps.notes,
      OLD_FILE,
      `${JSON.stringify({ v: 1, mark: was })}\n`,
    ).catch(() => this.#log('The folder’s old place couldn’t be noted.'));
  }

  /** No longer offers where the folder was for the Trash. */
  async #forgetOld(): Promise<void> {
    this.#old = null;
    await removeNote(this.#deps.notes, OLD_FILE).catch(() =>
      this.#log('The note of the folder’s old place couldn’t be removed.'),
    );
    this.#tell();
  }

  /** This Mac's note of where the folder with `id` was before its last
   *  move, as untrusted; null, and the note gone, where it is for another
   *  folder or isn't whole. */
  async #readOld(id: string): Promise<FolderMark | null> {
    const text = await readNote(this.#deps.notes, OLD_FILE, MAX_CHOSEN_BYTES);
    if (text === null) return null;
    let mark: FolderMark | null = null;
    try {
      mark = readMark(JSON.parse(text));
    } catch {
      mark = null;
    }
    if (mark && mark.id === id) return mark;
    await removeNote(this.#deps.notes, OLD_FILE).catch(() => {});
    return null;
  }

  #log(line: string): void {
    try {
      this.#deps.log?.(line);
    } catch {
      // A log that fails is never the folder's problem.
    }
  }

  #findOptions(): FindOptions {
    const places = this.#deps.pick.places;
    return (
      this.#deps.find ?? {
        // Never looked through: where macOS asks, and the system's own.
        skip: [...places.asks, ...places.system, ...places.appData],
      }
    );
  }

  /** What can be done with a picked folder; throws the refusal's words. */
  async #judge(picked: string): Promise<FolderPick> {
    const verdict = await examinePick(picked, this.#deps.pick);
    if (verdict.use === 'refused')
      throw refused(PICK_REFUSALS[verdict.refusal]);
    return verdict;
  }

  async #make(root: string): Promise<void> {
    try {
      await makeFolder(root, { writtenBy: this.#deps.writtenBy });
    } catch {
      throw refused(FOLDER_REFUSALS.notMade);
    }
  }

  /**
   * Opens the key of the folder at `root` with `password`, and keeps it on
   * this Mac, before the folder is used: throws the refusal's words, and
   * changes nothing, for a wrong password or a damaged lock. A folder with
   * no password has nothing to open. True when the key is kept only now,
   * so it can be forgotten if the folder isn't used after all.
   */
  async #typePassword(root: string, password: string): Promise<boolean> {
    if (typeof password !== 'string' || password.length === 0) {
      throw refused(FOLDER_KEY_PROBLEMS.password);
    }
    const check = await checkFolder(root);
    if (check.state !== 'ready') throw refused(FOLDER_REFUSALS.notNow);
    const own = await readOwnFile(root);
    if (!own || own.id !== check.id) throw refused(FOLDER_REFUSALS.notNow);
    if (own.keyLock === undefined || own.keyLock === null) return false;
    const opened = await unlockFolderKey(own.keyLock, password, own.id);
    if (!opened.ok) throw refused(FOLDER_KEY_PROBLEMS[opened.problem]);
    const had = await this.#deps.macKey.read(check.id);
    if (had?.equals(opened.key)) return false;
    try {
      await this.#deps.macKey.keep(check.id, opened.key);
    } catch {
      throw refused(FOLDER_REFUSALS.notSet);
    }
    return had === null;
  }

  /** Clears away a copy a move left half made when the core stopped. */
  async #clearMoving(): Promise<void> {
    const text = await readNote(this.#deps.notes, MOVING_FILE, 8 * 1024);
    if (text === null) return;
    try {
      const { v, dir } = JSON.parse(text) as Record<string, unknown>;
      if (v === 1 && typeof dir === 'string' && path.isAbsolute(dir)) {
        await clearMoving(dir);
      }
    } catch {
      this.#log('A move’s half-made copy couldn’t be cleared away.');
    }
    await removeNote(this.#deps.notes, MOVING_FILE).catch(() => {});
  }

  #keepMark(mark: FolderMark): Promise<void> {
    return writeNote(
      this.#deps.notes,
      CHOSEN_FILE,
      `${JSON.stringify({ v: 1, mark })}\n`,
    );
  }

  /** Starts a session for the folder at `root`, and says it is in use.
   *  With `opening`, the folder was in use already, and is taken in as the
   *  person chose: noted before the session starts. */
  async #use(
    root: string,
    folderId: string,
    opening?: { clash: ClashChoice; setUpLike: boolean },
  ): Promise<void> {
    // Offlane began to quit while a move was finishing: a session opened
    // now would never be stopped, and would go on writing after the quit.
    // The folder is noted where it is now, so the next start uses it.
    if (this.#quitting) return;
    const session = this.#deps.open(root, folderId);
    if (opening) {
      try {
        await session.beginOpening(opening);
      } catch (error) {
        // Never used without its opening: this Mac's would be written over
        // the folder's.
        await session.stop(0).catch(() => {});
        throw error;
      }
    }
    this.#session = session;
    this.#notes = [];
    this.#unlisten = session.onStatus(() => this.#tell());
    await this.#deps.inUse.use(root, () => this.#letGo(session));
    this.#changed();
    this.#tell();
    // Quit meanwhile, which stopped it: it isn't started again.
    if (this.#quitting) return;
    // Not waited for: a folder of 10,000 things is compared while the
    // launcher goes on answering from this Mac's copy.
    session.start().catch(() => this.#log('The folder couldn’t be compared.'));
    examinePick(root, this.#deps.pick)
      .then((verdict) => {
        if (this.#session !== session || verdict.use === 'refused') return;
        this.#notes = verdict.notes;
        this.#tell();
      })
      .catch(() => {});
  }

  /** Ends a session, which saves what waits, without letting the folder
   *  go: for a move, which puts another in its place. */
  async #end(session: FolderSession): Promise<void> {
    if (this.#carried?.session === session) this.#carried = null;
    this.#unlisten?.();
    this.#unlisten = null;
    if (this.#session === session) this.#session = null;
    await session.stop(QUIT_SAVE_MS);
    this.#tell();
  }

  /**
   * How the folder in use is let go of, from here or from Erase All and
   * every Reset: this Mac's note of it goes first, so a failure leaves it
   * in use, then the session ends, and the folder's key is forgotten.
   */
  async #letGo(session: FolderSession): Promise<void> {
    if (this.#moving) throw new Error('Moving.');
    if (this.#session !== session) return;
    // Marked before anything is awaited, so a move can't begin in between.
    this.#lettingGo = session;
    let before: string | null = null;
    try {
      // A change of the save folder just made is noted first, and where
      // results were before is taken now: it is forgotten further on.
      await this.#noting;
      before =
        this.#resultsBefore?.id === session.folderId
          ? this.#resultsBefore.dir
          : null;
      await removeNote(this.#deps.notes, CHOSEN_FILE);
      await this.#end(session);
    } finally {
      this.#lettingGo = null;
    }
    // Results never go on being saved to a folder no longer used, whether
    // it was stopped or let go of by a Reset.
    await this.#giveResultsBack(session.root, before);
    await this.#deps.macKey.forget().catch(() => {
      this.#log('The folder’s key couldn’t be forgotten on this Mac.');
    });
    // Nor is what the person chose for it carried out if it is used again.
    await forgetOpening(this.#deps.notes).catch(() => {});
    // Nor is where results were before given back for it any more: they
    // were given it above.
    await this.#forgetResultsBefore();
    // Nor is where it was before a move offered for the Trash any more.
    this.#old = null;
    await removeNote(this.#deps.notes, OLD_FILE).catch(() => {
      this.#log('The note of the folder’s old place couldn’t be removed.');
    });
    // The copies of the folder from before an update go too: a folder this
    // Mac no longer uses leaves nothing of it behind here.
    await rm(path.join(this.#deps.notes, BEFORE_DIR), {
      recursive: true,
      force: true,
    }).catch(() => {
      this.#log('Copies of the folder couldn’t be deleted from this Mac.');
    });
    await removeNote(this.#deps.notes, PUT_BACK_FILE).catch(() => {});
    this.#notes = [];
    // Told once the folder is forgotten, which happens just after this
    // returns, so whoever is told asks and finds none.
    setImmediate(() => this.#changed());
    this.#tell();
  }

  #changed(): void {
    try {
      this.#deps.changed?.();
    } catch {
      this.#log('A part couldn’t be told the folder changed.');
    }
  }

  #tell(): void {
    const view = this.view();
    const text = JSON.stringify(view);
    if (text === this.#last) return;
    this.#last = text;
    // Anything that changed may change where results would go back to: a
    // new folder, one moved, or the place they were before noted.
    this.#lookWhereBack();
    try {
      this.#deps.tell?.(view);
    } catch {
      // A face that fails is its own problem.
    }
  }
}
