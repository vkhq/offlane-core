// SPDX-License-Identifier: GPL-3.0-or-later
// The one owner of the Offlane folder: nothing else in the core writes to it.
//
// Each kind of thing with one file for each item joins through one small
// interface (FolderKind): list what the working copy has, read one item,
// check one read from the folder, and take one in. A part that is one file
// at the top of `support` (settings, aliases and the like, learnt ranking,
// this Mac's own settings) joins through a smaller one (FolderOneFile), and
// is written by the same steps, so later parts only join and never need an
// owner of their own.
//
// The owner is told when something changes or is deleted, waits as each
// part's pace says (shared/folder/saving.ts), and writes its file; a file is
// written only if what it holds changed. History is also written at once
// when a run ends. At start, and whenever the folder comes back, it compares
// the two copies file by file, by the rules in shared/folder/copies.ts: a
// change made here is written, a file is deleted only for a deletion the
// person made here, and what the working copy lacks is taken back from the
// folder, after a snapshot of the working copy. After each save it writes
// `contents.json` again, a count of what each part holds. A kind this Mac's
// catalogue says is in step, with nothing of it changed on either side, is
// passed by at a comparison (./catalogue.ts).
//
// Scripts join too (FolderScriptsPart), but the folder holds their only
// copy: their working copy is what `support/scripts` itself holds, as the
// launcher lists it, so the owner never writes one. Each comparison reads
// that listing, decides by the scripts' own rule (shared/folder/copies.ts),
// counts them in `contents.json`, and counts a script that can't be used
// as damaged, left as it is.
//
// Deletions are noted on this Mac before they are acted on, and the note is
// kept until each file is gone, so a stop at any moment can't bring a
// deleted item back. One that can't be noted is never dropped: whoever
// deleted it is told, and it is noted and made once there is room. Changes
// need no note: the next start's comparison finds whatever wasn't written.
//
// Every read and write is handed to a FolderWriter, which in the app does
// them on a thread of its own, so a slow or unplugged disk never holds up
// the core's main thread. A fault that is the whole folder's (unplugged,
// full, refused) changes the folder's state and stops writing; the folder
// is looked at again a while later, and everything is compared again then.
//
// A folder that was in use already, perhaps by another Mac, is opened as
// the person chose (shared/folder/opening.ts): what is done where this Mac
// and the folder hold the same thing, and the two differ. The opening is
// noted on this Mac until every part has been taken in, so one stopped
// half-way carries on at the next start with the same choice, and a locked
// part waits for the folder's password. A snapshot of every part is made
// before an opening compares anything, and nothing is compared without one.
// Until a part has been taken in, nothing of it is written to the folder.
//
// Before it writes what changed, the owner looks again at which Mac the
// folder names: once another Mac has taken it over, this one writes
// nothing more, and says so.
//
// A folder of an older support version is updated first (./migrate.ts), at
// each look at it: after an update of Offlane, when an older folder is
// opened, and when one comes back. Nothing else is written to it meanwhile,
// and the copies are compared only once it is done. A swap of `support` a
// stop left half-done is finished before anything else reads the folder.
//
// The folder's path is always given: nothing here has a default place, so
// no test can reach a real Offlane folder. No Electron import.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  folderUse,
  type SupportItem,
  type WorkingCopy,
  decideItem,
  planKind,
} from '../../shared/folder/copies';
import {
  type Fields,
  MAX_ITEM_BYTES,
  withinDepth,
} from '../../shared/folder/envelope';
import {
  CHAINS,
  itemToWrite,
  readItem,
  sameValue,
} from '../../shared/folder/forms';
import {
  isItemId,
  isKind,
  itemPath,
  KINDS,
  type Kind,
} from '../../shared/folder/kinds';
import {
  isDay,
  isItemId as isFileId,
  SCRIPTS,
  SUPPORT,
  SUPPORT_FILES,
} from '../../shared/folder/layout';
import {
  FILE_CHAINS,
  isOneFile,
  ONE_FILES,
  type OneFile,
  oneFilePath,
  oneFileToWrite,
  readOneFile,
  sealedName,
  WHOLE,
} from '../../shared/folder/oneFiles';
import {
  ALL_PARTS,
  type ClashChoice,
  decideClash,
  type Opening,
  openingNote,
  readOpeningNote,
  shortParts,
  type ShortPart,
} from '../../shared/folder/opening';
import {
  claimFolderFile,
  CONTENTS_PATH,
  contentsFile,
  contentsName,
  dueAt,
  type FolderFile,
  type FolderState,
  LOOK_AGAIN_MS,
  LOOKED_AT_AGAIN,
  isPart,
  lockedFolderFile,
  paceOf,
  type Part,
  type PrivateState,
  QUIT_SAVE_MS,
  readFolderFile,
  SAVED_WHEN_RUN_ENDS,
  stateAtStart,
  stateOfFault,
  WRITES_NOTHING,
} from '../../shared/folder/saving';
import {
  type FolderBefore,
  MAX_SWAP_LIST_BYTES,
  type MigrationState,
  STAGED,
  SWAP_LIST,
} from '../../shared/folder/migrating';
import {
  decideVersion,
  neededOfflane,
  readVersionFile,
  SUPPORT_VERSION,
  type VersionFile,
} from '../../shared/folder/version';
import type { KeySealer } from '../launcher/db';
import type { Clock } from '../launcher/scheduler';
import { FolderError, faultOf } from './disk';
import { keyFitsLock } from './key';
import { countHeld, countScripts, readContents } from './look';
import type { MacFolderKey } from './macKey';
import {
  beforeFor,
  dropOldBefore,
  finishSwap,
  migrateFolder,
  putBack,
  type StepHook,
  type SwapFinished,
} from './migrate';
import { type Migration, MIGRATIONS } from './migrations';
import { readNote, removeNote, writeNote } from './noteFile';
import {
  activePair,
  type FormPair,
  olderToWrite,
  olderWins,
  PAIRS,
  readPairMark,
} from '../../shared/folder/twoForms';
import { makeSnapshot, type SnapshotItem } from './snapshots';
import type { FolderWriter, Loaded, Sealing } from './writer';

/** One item as the working copy has it. */
export interface WorkingItem {
  value: Fields;
  /** When it last changed (ms). */
  changed: number;
}

/** How one kind of thing joins the folder. */
export interface FolderKind {
  kind: Kind;
  /** The ids the working copy has. Throws when the working copy can't be
   *  read: then nothing of this kind is written or deleted. */
  list(): Promise<readonly string[]>;
  /** One item as it is now; null where the working copy hasn't it. */
  read(id: string): Promise<WorkingItem | null>;
  /** What this kind makes of an item read from the folder, checked field by
   *  field as anything there is untrusted: every field it knows, with what
   *  it shows for it. Null for one it can't use. */
  check(id: string, value: Readonly<Fields>): Fields | null;
  /** Takes an item into the working copy, as `check` gave it. */
  takeIn(id: string, value: Fields, changed: number): Promise<void>;
}

/** How a part that is one file takes its file in, beyond what it does by
 *  itself, as the person chose while opening a folder in use already. */
export interface TakeInHow {
  /** The folder's takes the place of what is here, even where nothing
   *  here waits for it. */
  replace?: boolean;
  /** The folder's is joined with what is here, the folder's first where
   *  both name the same. */
  join?: boolean;
  /** It is another Mac's own settings, which this Mac is set up like:
   *  what can't work here is left as it is. */
  otherMac?: boolean;
}

/** How a part that is one file at the top of `support` joins the folder:
 *  settings, aliases and the like, learnt ranking, and this Mac's own
 *  settings. Its file is written, sealed where it is locked, waited for
 *  and compared as an item's is. */
export interface FolderOneFile {
  file: OneFile;
  /** The part as it is now; null where the working copy has none of it
   *  yet. Throws when it can't be read: then nothing is written for it. */
  read(): Promise<WorkingItem | null>;
  /** What this part makes of its file's value, checked field by field, as
   *  for an item. Null for one it can't use. */
  check(value: Readonly<Fields>): Fields | null;
  /** Takes the part into the working copy, as `check` gave it; `how`, if
   *  given, as an opening chose. */
  takeIn(value: Fields, changed: number, how?: TakeInHow): Promise<void>;
}

/** What `support/scripts` holds, as the launcher read it just now. */
export interface ScriptsHeld {
  /** Every file in it, by name: what `contents.json` counts. */
  files: readonly string[];
  /** The scripts listed as commands, by file name. */
  listed: readonly string[];
  /** Files that would be commands but can't be used (not the person's,
   *  changeable by others, too large, unreadable): left as they are. */
  unusable: readonly string[];
}

/** How scripts join the folder: their only copy is `support/scripts`, so
 *  nothing of them is written; each comparison reads it again. */
export interface FolderScriptsPart {
  /** Reads `support/scripts` again and lists what is in it; null where
   *  script commands don't use the Offlane folder's, so it isn't counted
   *  now. Throws when it can't be read. */
  read(): Promise<ScriptsHeld | null>;
}

/** Which kinds are already in step with the folder, so a comparison can
 *  pass them by (./catalogue.ts). */
export interface KindsInStep {
  /** Whether nothing of `kind` changed on either side since it was last in
   *  step with folder `folder`: asked once its two sides are listed, and
   *  only when no deletion of it is waiting. */
  passBy(
    kind: Kind,
    folder: string,
    sides: { working: ReadonlySet<string>; support: readonly string[] },
  ): boolean;
}

/** How the folder stands, for Settings. */
export interface FolderStatus {
  state: FolderState;
  /** Whether what is private is saved. */
  private: PrivateState;
  /** When something was last written (ms), or null. */
  savedAt: number | null;
  /** Changes and deletions not yet written. */
  waiting: number;
  /** Files that need a newer Offlane: left whole, and not taken in. */
  newer: number;
  /** Files that couldn't be read or used, and nothing here could replace:
   *  left as they are. */
  damaged: number;
  /** The parts holding a file that needs a newer Offlane, in order. */
  newerIn: Part[];
  /** The parts holding a damaged file, in order, then `scripts` when a
   *  script there can't be used. */
  damagedIn: (Part | typeof SCRIPTS)[];
  /** The parts that are one file which were compared, the last time each
   *  was, with no file of theirs in the folder and none written: only
   *  what a comparison of the part itself found, never what a part read
   *  for a snapshot, or one not compared yet, would suggest. */
  missingIn: Part[];
  /** The folder's support version, as its version file said at the last
   *  look; left out where there was none, or it couldn't be read. */
  version?: number;
  /** The lowest Offlane that can use the folder, where its version file
   *  names one. */
  needsOfflane?: string;
  /** Set while a folder that was in use already is being taken in. */
  opening?: {
    clash: ClashChoice;
    setUpLike: boolean;
    left: Part[];
    short: ShortPart[];
  };
  /** An update of the folder under way, or one that didn't finish; left
   *  out when there is none. */
  migration?: { state: MigrationState; from: number; to: number };
  /** The copy from before an update that Put Back would restore, where
   *  this Mac keeps one for this folder. */
  before?: FolderBefore;
}

export interface FolderSaverDeps {
  /** The Offlane folder. Always given; there is no default. */
  root: string;
  /** The folder's own id, where it is known: another Offlane folder found
   *  in its place is taken for this one being away, and never used. */
  folderId?: string;
  /** The core's own folder for its notes on the Offlane folder, on this
   *  Mac: deletions still to make, and snapshots. Never in the folder. */
  notes: string;
  writer: FolderWriter;
  /** This Mac's id (./thisMac.ts). */
  macId: () => Promise<string>;
  /** This Mac's name as people see it, written beside its id as it starts
   *  using the folder (./thisMac.ts). Without it, no name is written. */
  macName?: () => Promise<string | null>;
  /** The folder's key as this Mac keeps it (./macKey.ts). */
  macKey: Pick<MacFolderKey, 'read'>;
  /** Wraps snapshots' keys: this Mac's Keychain in the app. */
  sealer: KeySealer;
  /** Whether the working copy as a whole can be read. */
  workingCopy?: () => WorkingCopy;
  /** Which kinds a comparison can pass by. Not given, every kind is
   *  compared each time. */
  inStep?: KindsInStep;
  /** The most deletions kept noted at once; for tests. */
  maxNoted?: number;
  /** This Offlane's version, as an update records in the version file. */
  writtenBy?: string;
  /** The migrations carried, and the support version they come to; for
   *  tests, which make up their own. */
  migrations?: readonly Migration[];
  supportVersion?: number;
  /** Called before each step of an update that changes a disk; for tests. */
  migrateStep?: StepHook;
  /** The kinds saved in two forms for a while; for tests, which make up
   *  their own. */
  pairs?: readonly FormPair[];
  clock?: Clock;
  log?: (line: string) => void;
}

/** The note of deletions still to make, in the notes folder. */
export const DELETIONS_FILE = 'deleted.json';
/** The note of an opening still under way, in the notes folder. */
export const OPENING_FILE = 'opening.json';
const MAX_OPENING_BYTES = 64 * 1024;

/**
 * Forgets the choice noted for an opening still under way, when no session
 * runs: as the folder is let go of, or chosen again with no choice, so a
 * choice the person made once is never carried out on a later open. Kept
 * here, beside the note's only writer, so the note has one owner.
 */
export function forgetOpening(notes: string): Promise<void> {
  return removeNote(notes, OPENING_FILE);
}

/** This Mac's note of a folder whose copy from before an update was put
 *  back: it isn't updated again until Try Again. */
export const PUT_BACK_FILE = 'put-back.json';
/** The most deletions noted: far more than are ever waiting. */
const MAX_NOTED = 100_000;
const MAX_NOTE_BYTES = 16 * 1024 * 1024;

/**
 * A deletion that couldn't be noted on this Mac: too many were waiting,
 * or the note couldn't be written. It is still made, once there is room
 * in the note and while Offlane runs, but a stop before then would bring
 * the item back from the folder, so whoever deleted it is told.
 */
export class DeletionNotNoted extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeletionNotNoted';
  }
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/** Where an item's file is, from the Offlane folder; null for an id that
 *  can't name one. Both the folder's layout and the kinds' list must agree,
 *  so a file is only ever written where it is also found. */
export function filePath(kind: Kind, id: string): string | null {
  const inner = itemPath(kind, id);
  if (!inner) return null;
  if (kind === 'history' ? !isDay(id) : !isFileId(id)) return null;
  return `${SUPPORT}/${inner}`;
}

/** A file as text: readable ones laid out for a person to read, locked ones
 *  as small as they can be. */
const textOf = (fields: Fields, locked: boolean) =>
  locked ? JSON.stringify(fields) : `${JSON.stringify(fields, null, 2)}\n`;

const keyOf = (part: Part, id: string) => `${part}\u0000${id}`;

/** The parts that files named by keyOf belong to, each once, sorted. */
const partsOf = (keys: Iterable<string>): Part[] =>
  [...new Set([...keys].map((key) => key.slice(0, key.indexOf('\u0000'))))]
    .sort()
    .filter(isPart);

const isLocked = (part: Part) =>
  isOneFile(part) ? ONE_FILES[part].locked : KINDS[part].locked;

/** A file as it was read: its value in this Offlane's form, when it
 *  changed, and how to write it again changing only what changed. */
type Parsed =
  | {
      status: 'ok';
      value: Fields;
      changed: number;
      write: (understood: Fields, next: WorkingItem) => Fields | null;
    }
  | { status: 'newer' }
  | { status: 'bad' };

/** One file the owner brings in line: an item's, or a part's that is one
 *  file. Both are settled by the same steps, so both are written whole,
 *  privately and only when changed, and sealed where they are locked. */
interface Target {
  part: Part;
  id: string;
  relative: string;
  /** What a locked file is sealed as, from its place. */
  sealedAs: { kind: string; id: string };
  working(): Promise<WorkingItem | null>;
  parse(raw: unknown): Parsed;
  /** The file to write where there is none to keep anything of. */
  fresh(next: WorkingItem): Fields | null;
  check(value: Fields): Fields | null;
  takeIn(value: Fields, changed: number, how?: TakeInHow): Promise<void>;
  /** Takes the folder's item in as a copy under `id`: an item's only. */
  copy?(id: string, value: Fields, changed: number): Promise<void>;
}

/** The id of the copy Keep Both takes in of the folder's `id` of `part`,
 *  as it was last changed then: the same for the same item. */
function copyIdOf(
  folder: string,
  part: Part,
  id: string,
  changed: number,
): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([folder, part, id, changed]))
    .digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

export class FolderSaver {
  readonly #deps: FolderSaverDeps;
  readonly #clock: Clock;
  readonly #maxNoted: number;
  /** The disk's work, refused once the owner has stopped. */
  readonly #writer: FolderWriter;
  readonly #kinds = new Map<Kind, FolderKind>();
  readonly #files = new Map<OneFile, FolderOneFile>();
  #scripts: FolderScriptsPart | null = null;
  /** How many files `support/scripts` held when last read, if it was. */
  #scriptFiles: number | null = null;
  /** Scripts there that can't be used, by name. */
  readonly #scriptsDamaged = new Set<string>();
  /** Changes and deletions waiting, by part and id, with when each is due. */
  readonly #waiting = new Map<
    string,
    { part: Part; id: string; due: number }
  >();
  /** When each file was last written, by part and id, for a part written
   *  at most so often. */
  readonly #written = new Map<string, number>();
  /** Deletions noted, by kind: kept on this Mac until each file is gone. */
  #deleted = new Map<Kind, Set<string>>();
  /** Deletions there wasn't room to note: made once there is. */
  readonly #unnoted = new Map<Kind, Set<string>>();
  /** The files the folder holds, by part, as far as they were looked at:
   *  what `contents.json` counts. */
  readonly #held = new Map<Part, Set<string>>();
  /** `contents.json` as it was last read or written; undefined until it is
   *  read for the folder in use. */
  #contents: unknown = undefined;
  readonly #newer = new Set<string>();
  readonly #damaged = new Set<string>();
  /** One-file parts last compared with no file in the folder, and none
   *  written for them. Only read, through the status. */
  readonly #missing = new Set<string>();
  readonly #listeners = new Set<(status: FolderStatus) => void>();

  #state: FolderState = 'none';
  /** Not known until the folder's own file is read: a folder that isn't
   *  read yet is never said to have no password. */
  #private: PrivateState = 'unknown';
  #savedAt: number | null = null;
  #folder: FolderFile | null = null;
  /** What the version file said at the last look that read it. */
  #version: { version: number; needsOfflane: string | null } | null = null;
  /** An update under way or not finished, as the status says it. */
  #migration: { state: MigrationState; from: number; to: number } | null = null;
  /** The folder and version an update failed for, and what was said of
   *  it, until Try Again or the next start: it isn't made again by itself
   *  meanwhile. */
  #failedAt: { at: string; state: 'failed' | 'mac-full' } | null = null;
  #before: FolderBefore | null = null;
  #key: Buffer | null = null;
  #macId: string | null = null;
  /** The opening under way of the folder in use, if one is. */
  #opening: Opening | null = null;
  /** The folder whose note of an opening was read last. */
  #openingOf: string | null = null;
  #started = false;
  #stopped = false;
  /** Work is done one piece at a time, in the order asked. */
  #queue: Promise<void> = Promise.resolve();
  /** The note of deletions is written in turn too, apart from the work, so
   *  noting one never waits for a long comparison. */
  #notesQueue: Promise<void> = Promise.resolve();
  #cancelTimer: (() => void) | null = null;
  #cancelLook: (() => void) | null = null;
  #last: string = '';

  constructor(deps: FolderSaverDeps) {
    if (typeof deps.root !== 'string' || !path.isAbsolute(deps.root)) {
      throw new Error('The Offlane folder must be given.');
    }
    if (typeof deps.notes !== 'string' || !path.isAbsolute(deps.notes)) {
      throw new Error('The folder for notes must be given.');
    }
    this.#deps = deps;
    this.#clock = deps.clock ?? realClock;
    this.#maxNoted = deps.maxNoted ?? MAX_NOTED;
    // A piece of work still under way when the quit's time is up goes on
    // after the stop, but never reaches the disk again: the writer is
    // closed by then, and a thread writer would start a new thread, left
    // running behind the stop.
    const writer = deps.writer;
    const refused = () => Promise.reject(new FolderError('failed'));
    this.#writer = {
      check: () => (this.#stopped ? refused() : writer.check()),
      list: (kind) => (this.#stopped ? refused() : writer.list(kind)),
      load: (relative, sealing) =>
        this.#stopped ? refused() : writer.load(relative, sealing),
      save: (relative, text, sealing) =>
        this.#stopped ? refused() : writer.save(relative, text, sealing),
      remove: (relative) =>
        this.#stopped ? refused() : writer.remove(relative),
      tidy: (part) => (this.#stopped ? refused() : writer.tidy(part)),
      close: () => writer.close(),
    };
  }

  /** Scripts join the folder. Joined after the start, they are read at
   *  once. */
  joinScripts(part: FolderScriptsPart): void {
    if (this.#scripts) throw new Error('Scripts have joined.');
    this.#scripts = part;
    if (this.#started) {
      this.#run(async () => {
        await this.#compareScripts();
        await this.#writeContents();
      }).catch(() => {});
    }
  }

  /** A kind, or a part that is one file, joins the folder. Joined after
   *  the start, it is compared at once. */
  join(part: FolderKind | FolderOneFile): void {
    if ('file' in part) {
      if (!isOneFile(part.file)) throw new Error('That isn’t a part.');
      if (this.#files.has(part.file)) throw new Error('That part has joined.');
      this.#files.set(part.file, part);
      if (this.#started) {
        this.#run(() => this.#compareFile(part)).catch(() => {});
      }
      return;
    }
    if (!isKind(part.kind)) throw new Error('That isn’t a kind.');
    if (this.#kinds.has(part.kind)) throw new Error('That kind has joined.');
    this.#kinds.set(part.kind, part);
    if (this.#started) {
      this.#run(() => this.#compareKind(part)).catch(() => {});
    }
  }

  status(): FolderStatus {
    let unnoted = 0;
    for (const ids of this.#unnoted.values()) unnoted += ids.size;
    const opening = this.#openingHere();
    return {
      state: this.#state,
      private: this.#private,
      savedAt: this.#savedAt,
      waiting: this.#waiting.size + unnoted,
      newer: this.#newer.size,
      damaged: this.#damaged.size + this.#scriptsDamaged.size,
      newerIn: partsOf(this.#newer),
      damagedIn: [
        ...partsOf(this.#damaged),
        ...(this.#scriptsDamaged.size > 0 ? ([SCRIPTS] as const) : []),
      ],
      missingIn: partsOf(this.#missing),
      ...(opening
        ? {
            opening: {
              clash: opening.clash,
              setUpLike: opening.setUpLike,
              left: [...opening.left],
              short: (opening.short ?? []).map((each) => ({ ...each })),
            },
          }
        : {}),
      ...(this.#version
        ? {
            version: this.#version.version,
            ...(this.#version.needsOfflane === null
              ? {}
              : { needsOfflane: this.#version.needsOfflane }),
          }
        : {}),
      ...(this.#migration && { migration: { ...this.#migration } }),
      ...(this.#before && { before: { ...this.#before } }),
    };
  }

  /** Calls `listener` each time the status changes; gives what stops it. */
  onStatus(listener: (status: FolderStatus) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Looks at the folder and compares the two copies. Safe to call again:
   *  each time compares everything again. */
  start(): Promise<void> {
    this.#started = true;
    return this.#run(() => this.#open());
  }

  /** The folder was used by another Mac, and the person said to use it on
   *  this one: it names this Mac, and the copies are compared. */
  useHere(): Promise<void> {
    this.#started = true;
    return this.#run(async () => {
      if (!(await this.#finishTakenSwap())) return;
      const own = await this.#readOwnFile();
      if (!own) return;
      await this.#claim(own.raw);
      await this.#open();
    });
  }

  /**
   * The person chose to use this folder here, though it was in use
   * already: it is noted on this Mac as an opening, with what they chose,
   * before anything is compared. The folder is then named as this Mac's,
   * and each part is taken in by that choice. Throws, and nothing is
   * noted, when the note can't be written or the folder isn't the one
   * this owner was made for.
   */
  async beginOpening(choice: {
    clash: ClashChoice;
    setUpLike: boolean;
  }): Promise<void> {
    let failure: unknown = new Error('Not noted.');
    await this.#run(async () => {
      if (!(await this.#finishTakenSwap())) return;
      const own = await this.#readOwnFile();
      if (!own) return;
      if (
        this.#deps.folderId !== undefined &&
        own.file.id !== this.#deps.folderId
      ) {
        return;
      }
      // The parts joined now are taken in by the choice: every part of
      // Offlane that keeps things joins as the folder's session is made.
      const joined = new Set<Part>([
        ...this.#kinds.keys(),
        ...this.#files.keys(),
      ]);
      const opening: Opening = {
        folder: own.file.id,
        clash: choice.clash,
        setUpLike: choice.setUpLike,
        left: ALL_PARTS.filter((part) => joined.has(part)),
        claim: true,
        short: null,
      };
      try {
        await this.#writeOpening(opening);
      } catch (error) {
        failure = error;
        return;
      }
      this.#opening = opening;
      this.#openingOf = opening.folder;
      failure = null;
    });
    if (failure) throw failure;
  }

  /** The folder's key may have come to this Mac, or gone: what is private
   *  is compared again, and an update that waited for it is made. */
  keyChanged(): Promise<void> {
    return this.start();
  }

  /** Try Again: an update that failed, or whose copy from before was put
   *  back, is made again. */
  updateAgain(): Promise<void> {
    this.#started = true;
    return this.#run(async () => {
      this.#failedAt = null;
      await removeNote(this.#deps.notes, PUT_BACK_FILE);
      await this.#open();
    });
  }

  /**
   * Put Back: the latest copy of `support` from before an update, kept on
   * this Mac, takes the place of the folder's. What it holds now is kept
   * on this Mac first. The folder isn't updated again until Try Again, and
   * nothing is written to it meanwhile. Gives whether it was put back.
   */
  async putBack(): Promise<boolean> {
    let done = false;
    await this.#run(async () => {
      if (!this.#started) return;
      if (this.#state !== 'ready' && this.#state !== 'locked') {
        if (
          this.#state !== 'migrating' ||
          this.#migration?.state === 'running'
        ) {
          return;
        }
      }
      const own = await this.#readOwnFile();
      if (!own) return;
      const id = own.file.id;
      if (this.#deps.folderId !== undefined && id !== this.#deps.folderId) {
        return;
      }
      const version = this.#version?.version;
      const before = await beforeFor(this.#deps.notes, id, this.#clock.now());
      if (version === undefined || !before) return;
      // Noted before the swap, so a stop in the middle never has the next
      // start update again what was just put back. Taken away if nothing
      // was put back.
      await writeNote(
        this.#deps.notes,
        PUT_BACK_FILE,
        `${JSON.stringify({ v: 1, folderId: id, version: before.version })}\n`,
      );
      const result = await putBack({
        root: this.#deps.root,
        notes: this.#deps.notes,
        folderId: id,
        version,
        now: this.#clock.now,
        stopped: () => this.#stopped,
        ...(this.#deps.migrateStep && { step: this.#deps.migrateStep }),
      });
      if (!result.ok) {
        // Before its swap began, the folder is as it was, so the note
        // goes; after, the next look finishes the swap, and it stays.
        if (!result.swapping) {
          await removeNote(this.#deps.notes, PUT_BACK_FILE).catch(() => {});
        }
        // This Mac's disk filling is no fault of the folder's, whose state
        // is left as it was.
        const state =
          result.fault && !result.onThisMac ? stateOfFault(result.fault) : null;
        if (state) this.#setState(state);
        this.#log('The copy from before the update couldn’t be put back.');
        return;
      }
      done = true;
      await this.#open();
    });
    return done;
  }

  /** What `folder.json` says now, read again, in turn with the rest of the
   *  work; null where it can't be read or isn't sound. */
  async folderFile(): Promise<FolderFile | null> {
    let found: FolderFile | null = null;
    await this.#run(async () => {
      const loaded = await this.#writer.load(
        `${SUPPORT}/${SUPPORT_FILES.folder}`,
      );
      if (loaded.status !== 'ok') return;
      try {
        found = readFolderFile(JSON.parse(loaded.text));
      } catch {
        found = null;
      }
    });
    return found;
  }

  /**
   * Writes the folder's key's lock into `folder.json`, keeping all else in
   * it, for the folder whose id is `folderId`. Refused, and nothing is
   * written, unless the folder is ready and is still that folder: a
   * password is never set on a folder this Mac isn't saving to.
   */
  async setKeyLock(
    folderId: string,
    lock: Record<string, unknown>,
  ): Promise<void> {
    // Not saved unless the work below says so: a stop before it runs
    // leaves it unsaved too.
    let failure: unknown = new Error('Not saved.');
    await this.#run(async () => {
      if (this.#state !== 'ready') return;
      const own = await this.#readOwnFile();
      if (!own || own.file.id !== folderId) return;
      const next = lockedFolderFile(own.raw, lock);
      try {
        await this.#writer.save(
          `${SUPPORT}/${SUPPORT_FILES.folder}`,
          `${JSON.stringify(next, null, 2)}\n`,
        );
      } catch (error) {
        failure = error;
        // A fault of the whole folder sets its state, as for any file.
        throw error;
      }
      this.#folder = readFolderFile(next);
      failure = null;
    });
    if (failure) throw failure;
  }

  /** An item changed in the working copy. Its file is written when its
   *  kind's wait is over (shared/folder/saving.ts). */
  changed(kind: Kind, id: string): void {
    if (this.#stopped || !this.#kinds.has(kind) || !isItemId(kind, id)) return;
    // Made again since it was deleted: it is no longer to be deleted.
    this.#unnoted.get(kind)?.delete(id);
    if (this.#deleted.get(kind)?.has(id)) {
      this.#unnote(kind, id).catch(() => {
        this.#log('The note of a deletion couldn’t be changed on this Mac.');
      });
    }
    this.#change(kind, id);
  }

  /** A part that is one file changed in the working copy. */
  fileChanged(file: OneFile): void {
    if (this.#stopped || !this.#files.has(file)) return;
    this.#change(file, WHOLE);
  }

  /** A run of `kind` ended: what waits of it is written now rather than
   *  after its wait, for a kind that is saved so (History). */
  runEnded(kind: Kind): void {
    if (this.#stopped || !SAVED_WHEN_RUN_ENDS.has(kind)) return;
    const now = this.#clock.now();
    let any = false;
    for (const each of this.#waiting.values()) {
      if (each.part === kind && each.due > now) {
        each.due = now;
        any = true;
      }
    }
    if (any) this.#schedule();
  }

  /**
   * An item was deleted in Offlane by the person. The deletion is noted on
   * this Mac before this settles, and its file goes when its wait is over.
   * Throws DeletionNotNoted when it couldn't be noted: it is still made,
   * once there is room, but isn't kept across a stop until then.
   */
  async deleted(kind: Kind, id: string): Promise<void> {
    if (this.#stopped || !this.#kinds.has(kind) || !isItemId(kind, id)) return;
    let ids = this.#deleted.get(kind);
    if (!ids?.has(id)) {
      if (this.#notedCount() >= this.#maxNoted) {
        // Kept here and made once there is room in the note, so it is
        // never acted on without being noted first, nor lost while
        // Offlane runs; whoever deleted it is told it isn't kept yet.
        let held = this.#unnoted.get(kind);
        if (!held) this.#unnoted.set(kind, (held = new Set()));
        held.add(id);
        this.#tell();
        throw new DeletionNotNoted(
          'Too many deletions are waiting to be saved to the Offlane folder. This one is saved once they are.',
        );
      }
      this.#unnoted.get(kind)?.delete(id);
      if (!ids) this.#deleted.set(kind, (ids = new Set()));
      ids.add(id);
      this.#change(kind, id);
      try {
        await this.#saveNotes();
      } catch {
        // The deletion is still made in a moment, only not kept noted
        // across a stop, so whoever deleted it is told.
        throw new DeletionNotNoted(
          'A deletion couldn’t be noted on this Mac. It is saved to the Offlane folder in a moment.',
        );
      }
      return;
    }
    this.#change(kind, id);
  }

  /** Settles once all work asked for so far is done. */
  async idle(): Promise<void> {
    await this.#queue;
    await this.#notesQueue;
  }

  /** Writes everything waiting, now. */
  saveNow(): Promise<void> {
    for (const each of this.#waiting.values()) each.due = 0;
    return this.#run(() => this.#flush());
  }

  /**
   * Saves what is waiting as Offlane quits, for at most `budget` ms; what
   * is left is found by the next start's comparison, and deletions are
   * kept noted. Nothing is written after this.
   */
  async stop(budget = QUIT_SAVE_MS): Promise<void> {
    if (this.#stopped) return;
    this.#cancelTimer?.();
    this.#cancelLook?.();
    const saving = this.saveNow();
    let cancel = () => {};
    const timeUp = new Promise<void>((resolve) => {
      cancel = this.#clock.wait(budget, resolve);
    });
    // The note of deletions is waited for too: it is on this Mac's own
    // disk, and a deletion must stay noted across the stop.
    const notes = this.#notesQueue;
    await Promise.race([Promise.all([saving.catch(() => {}), notes]), timeUp]);
    this.#stopped = true;
    this.#cancelTimer?.();
    this.#cancelLook?.();
    // A write the disk still holds is given up, and its file closed, so
    // nothing is left open behind the stop. What it didn't write is found
    // by the next start's comparison. The closing is waited for within the
    // same budget only: on a disk that hangs, a file's close and the
    // thread's end wait for the stuck call, which may never return.
    const closing = this.#deps.writer.close().catch(() => {});
    await Promise.race([closing, timeUp]);
    cancel();
  }

  // ---- Work, one piece at a time

  #run(work: () => Promise<void>): Promise<void> {
    const run = async () => {
      if (this.#stopped) return;
      try {
        await work();
      } catch (error) {
        this.#failed(error);
      }
      this.#schedule();
      this.#tell();
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => {});
    return next;
  }

  /** A piece of work stopped: by a fault of the whole folder's, which sets
   *  its state, or by something else, which is logged. */
  #failed(error: unknown): void {
    if (this.#stopped) return;
    const state = stateOfFault(faultOf(error));
    if (state) {
      this.#setState(state);
    } else {
      this.#log(`Saving to the Offlane folder stopped: ${faultOf(error)}.`);
    }
  }

  #setState(state: FolderState): void {
    this.#state = state;
    this.#cancelLook?.();
    this.#cancelLook = null;
    if (LOOKED_AT_AGAIN.has(state) && !this.#stopped) {
      this.#cancelLook = this.#clock.wait(LOOK_AGAIN_MS, () => {
        this.#cancelLook = null;
        this.start().catch(() => {});
      });
    }
  }

  #tell(): void {
    const status = this.status();
    const now = JSON.stringify(status);
    if (now === this.#last) return;
    this.#last = now;
    for (const listener of this.#listeners) {
      try {
        listener(status);
      } catch {
        // A listener that fails is its own problem, never the folder's.
      }
    }
  }

  #log(line: string): void {
    try {
      this.#deps.log?.(line);
    } catch {
      // As above.
    }
  }

  // ---- Waiting

  /** Whether a file of `part` can be written now: one that is locked only
   *  once the folder's key is here. */
  #writable(part: Part): boolean {
    return !isLocked(part) || this.#key !== null;
  }

  /** A change to one file: it waits as its part's pace says. */
  #change(part: Part, id: string): void {
    const key = keyOf(part, id);
    const due = dueAt(
      paceOf(part),
      this.#clock.now(),
      this.#waiting.get(key)?.due ?? null,
      this.#written.get(key) ?? null,
    );
    this.#wait(part, id, due);
  }

  #wait(part: Part, id: string, due: number): void {
    // What is private isn't kept waiting without the key: everything is
    // compared when the key comes, and a deletion is noted meanwhile.
    if (!this.#writable(part)) return;
    this.#waiting.set(keyOf(part, id), { part, id, due });
    this.#schedule();
    this.#tell();
  }

  #schedule(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    if (this.#stopped || WRITES_NOTHING.has(this.#state)) return;
    let first = Infinity;
    for (const each of this.#waiting.values()) {
      // One that can't be written now would only wake this again at once.
      if (each.due < first && this.#flushable(each.part)) first = each.due;
    }
    if (first === Infinity) return;
    const ms = Math.max(0, first - this.#clock.now());
    this.#cancelTimer = this.#clock.wait(ms, () => {
      this.#cancelTimer = null;
      this.#run(() => this.#flush()).catch(() => {});
    });
  }

  /** Writes every file whose wait is over, then `contents.json`. */
  async #flush(): Promise<void> {
    try {
      if (WRITES_NOTHING.has(this.#state)) return;
      if (this.#hasDue() && !(await this.#stillUsedHere())) return;
      let settled = 0;
      for (;;) {
        // Looked at again after each file, as a deletion made there can
        // make room in the note for one that waited, which is then due.
        const now = this.#clock.now();
        const each = [...this.#waiting.values()]
          .filter((one) => one.due <= now && this.#flushable(one.part))
          .sort((a, b) => a.due - b.due)[0];
        if (!each || this.#stopped) break;
        const key = keyOf(each.part, each.id);
        // Taken off before it is written, so a change made meanwhile
        // waits again; put back if the folder stops the write.
        this.#waiting.delete(key);
        const target = this.#targetOf(each.part, each.id);
        if (!target) continue;
        try {
          if (isOneFile(each.part)) {
            await this.#settle(target, 'ask');
          } else {
            const working = this.#deleted.get(each.part)?.has(each.id)
              ? 'deleted'
              : 'present';
            // The old form goes first, while the deletion is still noted,
            // so a stop can't leave it behind for an older Offlane.
            if (working === 'deleted') {
              await this.#keepOlder(each.part, each.id, working);
            }
            await this.#settle(target, working);
            if (working === 'present') {
              await this.#keepOlder(each.part, each.id, working);
            }
          }
          settled += 1;
        } catch (error) {
          // A fault of the whole folder stops the rest, which waits for it
          // to be back; one of this file alone is counted, and the file is
          // tried again at its next change or the next start.
          if (!this.#oneFile(error, each.part, each.id)) {
            if (!this.#waiting.has(key)) this.#waiting.set(key, each);
            throw error;
          }
        }
      }
      if (settled > 0) await this.#writeContents();
    } finally {
      this.#schedule();
    }
  }

  /** Whether something waiting is due now, and can be written. */
  #hasDue(): boolean {
    const now = this.#clock.now();
    for (const one of this.#waiting.values()) {
      if (one.due <= now && this.#flushable(one.part)) return true;
    }
    return false;
  }

  /** Whether a change of `part` may be written as it waits: never one of
   *  a part an opening hasn't taken in yet, as this Mac's would be written
   *  over the folder's before the person's choice is made for it. */
  #flushable(part: Part): boolean {
    if (!this.#writable(part)) return false;
    return !this.#openingHere()?.left.includes(part);
  }

  /**
   * Whether the folder still names this Mac, or none, as its user, read
   * again: another Mac may have taken it over since it was opened. If it
   * has, nothing more is written, and the folder says so. A folder whose
   * own file can't be read now is left to the next look.
   */
  async #stillUsedHere(): Promise<boolean> {
    const loaded = await this.#writer.load(
      `${SUPPORT}/${SUPPORT_FILES.folder}`,
    );
    if (loaded.status !== 'ok') return true;
    let file: FolderFile | null = null;
    try {
      file = readFolderFile(JSON.parse(loaded.text));
    } catch {
      file = null;
    }
    if (!file || file.id !== this.#folder?.id || file.usedBy === null) {
      return true;
    }
    if (file.usedBy === (await this.#thisMac())) return true;
    this.#log('Another Mac is using the Offlane folder now.');
    this.#setState('elsewhere');
    return false;
  }

  // ---- An opening under way

  /** The opening of the folder in use, if one is under way. */
  #openingHere(): Opening | null {
    const opening = this.#opening;
    return opening && opening.folder === this.#folder?.id ? opening : null;
  }

  /** Reads the note of an opening for folder `id`, once for each folder:
   *  one stopped half-way carries on. A note of another folder's opening is
   *  let go of. */
  async #loadOpening(id: string): Promise<void> {
    if (this.#openingOf === id) return;
    this.#openingOf = id;
    this.#opening = null;
    const text = await readNote(
      this.#deps.notes,
      OPENING_FILE,
      MAX_OPENING_BYTES,
    ).catch(() => null);
    if (text === null) return;
    let found: Opening | null = null;
    try {
      found = readOpeningNote(JSON.parse(text));
    } catch {
      found = null;
    }
    if (!found) {
      this.#log('The note of a folder being opened isn’t whole.');
      return;
    }
    // Another folder's: it was let go of before its opening was done.
    if (found.folder !== id) {
      await removeNote(this.#deps.notes, OPENING_FILE).catch(() => {});
      return;
    }
    this.#opening = found;
  }

  #writeOpening(opening: Opening): Promise<void> {
    return writeNote(
      this.#deps.notes,
      OPENING_FILE,
      `${JSON.stringify(openingNote(opening))}\n`,
    );
  }

  /** Notes the opening as it is now: let go of once every part is in. One
   *  that can't be noted is said, and is noted again at its next change. */
  async #keepOpening(
    opening: Opening | null = this.#openingHere(),
  ): Promise<void> {
    if (!opening) return;
    try {
      if (opening.left.length === 0) {
        this.#opening = null;
        await removeNote(this.#deps.notes, OPENING_FILE);
      } else {
        await this.#writeOpening(opening);
      }
    } catch {
      this.#log('The note of the folder being opened couldn’t be saved.');
    }
  }

  /** Part `part` was taken in, as the opening chose. */
  async #openedPart(part: Part): Promise<void> {
    const opening = this.#openingHere();
    if (!opening || !opening.left.includes(part)) return;
    opening.left = opening.left.filter((each) => each !== part);
    await this.#keepOpening();
  }

  /** What the folder lacked as it was opened, counted once, before
   *  anything is written to it. */
  async #countShort(opening: Opening): Promise<void> {
    if (opening.short !== null) return;
    const contents = await readContents(this.#writer);
    const held = await countHeld(
      this.#writer,
      await countScripts(this.#deps.root).catch(() => null),
    );
    opening.short = shortParts(contents, held);
    await this.#keepOpening(opening);
  }

  // ---- Opening and comparing

  /** The folder's own file, read as untrusted. Null where the folder isn't
   *  usable, its state then set. */
  async #readOwnFile(): Promise<{
    file: FolderFile;
    raw: Record<string, unknown>;
  } | null> {
    const loaded = await this.#writer.load(
      `${SUPPORT}/${SUPPORT_FILES.folder}`,
    );
    if (loaded.status !== 'ok') {
      this.#setState('damaged');
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(loaded.text);
    } catch {
      raw = null;
    }
    const file = readFolderFile(raw);
    if (!file) {
      this.#setState('damaged');
      return null;
    }
    return { file, raw: raw as Record<string, unknown> };
  }

  async #claim(raw: Record<string, unknown>): Promise<void> {
    const macId = await this.#thisMac();
    // Read each time, as the person may have renamed the Mac since. A name
    // that can't be read never stops the folder being used.
    const name = (await this.#deps.macName?.().catch(() => null)) ?? null;
    const claimed = claimFolderFile(raw, macId, name);
    const text = `${JSON.stringify(claimed, null, 2)}\n`;
    await this.#writer.save(`${SUPPORT}/${SUPPORT_FILES.folder}`, text);
  }

  /** Finishes a swap a stop left, from its list, and clears away what
   *  was left without one. Only once the folder is known to be this
   *  Mac's. */
  #finishSwap(): Promise<SwapFinished> {
    return finishSwap(this.#deps.root, {
      ...(this.#deps.folderId !== undefined && {
        folderId: this.#deps.folderId,
      }),
      ...(this.#deps.migrateStep && { step: this.#deps.migrateStep }),
    });
  }

  /**
   * Where a swap's list is written, finishes it as the person takes the
   * folder on here, so this Mac becomes its user: claimed before, the claim
   * would be in the old `support`, which the swap replaces, or nowhere
   * while it is moved aside. False, with the folder damaged, where the
   * swap can't be finished.
   */
  async #finishTakenSwap(): Promise<boolean> {
    const listed =
      (await readNote(this.#deps.root, SWAP_LIST, MAX_SWAP_LIST_BYTES)) !==
      null;
    if (listed && (await this.#finishSwap()) === 'stuck') {
      this.#setState('damaged');
      return false;
    }
    return true;
  }

  /**
   * Where a swap's list is written, finishes the swap before anything
   * reads the folder, if the folder is this Mac's: its own file is read
   * from `support`, or from the new one while that is aside. Another
   * Mac's folder is left exactly as it is, for the Mac it is used by, or
   * for this one once it is taken on here. The state to set where the
   * folder isn't opened further; null where it goes on.
   */
  async #finishOwnSwap(): Promise<FolderState | null> {
    const root = this.#deps.root;
    const list = await readNote(root, SWAP_LIST, MAX_SWAP_LIST_BYTES);
    if (list === null) return null;
    let file: FolderFile | null = null;
    for (const dir of [SUPPORT, STAGED]) {
      const text = await readNote(
        path.join(root, dir),
        SUPPORT_FILES.folder,
        MAX_NOTE_BYTES,
      );
      if (text === null) continue;
      try {
        file = readFolderFile(JSON.parse(text));
      } catch {
        file = null;
      }
      break;
    }
    if (!file) return 'damaged';
    if (this.#deps.folderId !== undefined && file.id !== this.#deps.folderId) {
      return 'away';
    }
    const use = folderUse({
      usedBy: file.usedBy,
      thisMac: await this.#thisMac(),
      workingCopy: this.#deps.workingCopy?.() ?? 'ok',
    });
    if (use.action === 'elsewhere') {
      // Unless the person chose to use it here, and it is to be named as
      // this Mac's: then this Mac is its user.
      await this.#loadOpening(file.id);
      const claiming =
        this.#opening?.folder === file.id && this.#opening.claim === true;
      if (!claiming) return 'elsewhere';
    }
    if (use.action === 'offer-restore') return 'restore';
    return (await this.#finishSwap()) === 'stuck' ? 'damaged' : null;
  }

  async #thisMac(): Promise<string> {
    this.#macId ??= await this.#deps.macId();
    return this.#macId;
  }

  /** Looks at the folder. `updated` once an update was just made, so a
   *  folder that still reads as older is never updated twice in a row. */
  async #open(updated = false): Promise<void> {
    this.#cancelLook?.();
    this.#cancelLook = null;
    this.#migration = null;
    // A swap a stop left half-done is finished before anything reads the
    // folder, by the Mac the folder is used by only; one that can't be is
    // never guessed at. What is there without a list may be an update
    // another Mac is making, and is cleared away only once the folder is
    // known to be this Mac's, below.
    const early = await this.#finishOwnSwap();
    if (early) return this.#setState(early);
    await dropOldBefore(this.#deps.notes, this.#clock.now()).catch(() =>
      this.#log('Old copies of the Offlane folder couldn’t be deleted.'),
    );
    const check = await this.#writer.check();
    const found =
      check.state === 'ready' ? readVersionFile(check.version) : null;
    // A folder that is away, or that macOS won't show, is taken to be as
    // it was last read; one that is no Offlane folder now says nothing.
    const before = this.#version;
    if (check.state === 'ready') {
      this.#version = found && {
        version: found.version,
        needsOfflane: neededOfflane(check.version),
      };
    } else if (check.state === 'not-offlane' || check.state === 'damaged') {
      this.#version = null;
    }
    const state = stateAtStart(
      check.state === 'ready'
        ? { check: 'ready', version: decideVersion(found, this.#known()) }
        : { check: check.state },
    );
    if (state !== 'ready' && state !== 'migrating') {
      return this.#setState(state);
    }
    const own = await this.#readOwnFile();
    if (!own) return;
    if (
      this.#deps.folderId !== undefined &&
      own.file.id !== this.#deps.folderId
    ) {
      // Another folder in its place: what its version file says is not
      // this folder's, which is away and so as it was last read.
      this.#version = before;
      return this.#setState('away');
    }
    const thisMac = await this.#thisMac();
    await this.#loadOpening(own.file.id);
    // Asked of this folder by its id: it is recorded as the one in use only
    // further on.
    const opening =
      this.#opening?.folder === own.file.id ? this.#opening : null;
    const use = folderUse({
      usedBy: own.file.usedBy,
      thisMac,
      workingCopy: this.#deps.workingCopy?.() ?? 'ok',
    });
    // The person chose to use it here: it is named as this Mac's, once.
    // Taken over by another Mac since then, it is that Mac's.
    const claim = opening?.claim === true && use.action === 'elsewhere';
    if (use.action === 'elsewhere' && !claim) {
      return this.#setState('elsewhere');
    }
    if (use.action === 'offer-restore') return this.#setState('restore');
    if ((await this.#finishSwap()) === 'stuck') {
      return this.#setState('damaged');
    }
    const kept = await beforeFor(
      this.#deps.notes,
      own.file.id,
      this.#clock.now(),
    ).catch(() => null);
    this.#before = kept && { at: kept.at, version: kept.version };
    if (state === 'migrating') {
      // Updated first; only then is anything else written, this Mac's
      // claim on the folder included, so an update that fails leaves the
      // folder as it was.
      if (
        !updated &&
        found &&
        check.state === 'ready' &&
        (await this.#migrate(own.file, found, check.version as object))
      ) {
        return this.#open(true);
      }
      this.#migration ??= {
        state: 'failed',
        from: found?.version ?? 0,
        to: this.#known(),
      };
      return this.#setState('migrating');
    }
    if (own.file.usedBy === null || claim) await this.#claim(own.raw);
    if (opening?.claim) {
      opening.claim = false;
      await this.#keepOpening(opening);
    }
    if (this.#folder?.id !== own.file.id) {
      // Another folder than before: deletions noted for the one before
      // aren't this one's. Those noted before any folder was opened are.
      const noted = await this.#readNotes(own.file.id);
      if (this.#folder === null) {
        for (const [kind, ids] of this.#deleted) {
          const set = noted.get(kind) ?? new Set<string>();
          for (const id of ids) set.add(id);
          noted.set(kind, set);
        }
      }
      this.#deleted = noted;
      this.#newer.clear();
      this.#damaged.clear();
      this.#missing.clear();
      this.#held.clear();
      this.#scriptFiles = null;
      this.#scriptsDamaged.clear();
      this.#folder = own.file;
      await this.#saveNotes();
    }
    this.#folder = own.file;
    // Read anew at each look, as it may have been copied over since.
    this.#contents = undefined;
    await this.#readKey();
    this.#setState(this.#private === 'locked' ? 'locked' : 'ready');
    if (opening) {
      await this.#countShort(opening);
      // A folder with no password holds nothing private, so there is
      // nothing of those parts to take in: waiting for them would leave
      // the opening under way for good. Once a password is set here, they
      // are saved to the folder as any change is.
      if (this.#private === 'no-password' && opening.left.some(isLocked)) {
        opening.left = opening.left.filter((part) => !isLocked(part));
        await this.#keepOpening(opening);
      }
    }
    await this.#compareAll();
  }

  /** The support version this Offlane writes. */
  #known(): number {
    return this.#deps.supportVersion ?? SUPPORT_VERSION;
  }

  /** The folder's key, where this Mac keeps the one its lock holds. */
  async #keyOf(folder: FolderFile): Promise<Buffer | null> {
    if (folder.keyLock === undefined || folder.keyLock === null) return null;
    const key = await this.#deps.macKey.read(folder.id).catch(() => null);
    return key && keyFitsLock(key, folder.keyLock) ? key : null;
  }

  /** Whether the copy from before an update was put back for this folder
   *  at this version, so it isn't updated again until Try Again. */
  async #heldBack(folderId: string, version: number): Promise<boolean> {
    const text = await readNote(this.#deps.notes, PUT_BACK_FILE, 4096);
    if (text === null) return false;
    try {
      const note = JSON.parse(text) as Record<string, unknown>;
      return note.folderId === folderId && note.version === version;
    } catch {
      return false;
    }
  }

  /**
   * Updates the folder from the version its file says to the one this
   * Offlane writes. Gives whether it was made; otherwise says why in the
   * status, and the folder is as it was, or its swap is finished at the
   * next look.
   */
  async #migrate(
    folder: FolderFile,
    found: VersionFile,
    raw: object,
  ): Promise<boolean> {
    const from = found.version;
    const to = this.#known();
    const at = `${folder.id}\u0000${from}\u0000${to}`;
    if (await this.#heldBack(folder.id, from)) {
      this.#migration = { state: 'put-back', from, to };
      return false;
    }
    if (this.#failedAt?.at === at) {
      this.#migration = { state: this.#failedAt.state, from, to };
      return false;
    }
    this.#migration = { state: 'running', from, to };
    this.#setState('migrating');
    this.#tell();
    const result = await migrateFolder({
      root: this.#deps.root,
      notes: this.#deps.notes,
      folderId: folder.id,
      from,
      to,
      versionFile: raw,
      migrations: this.#deps.migrations ?? MIGRATIONS,
      appVersion: this.#deps.writtenBy ?? '0.0.0',
      now: this.#clock.now,
      key: await this.#keyOf(folder),
      stopped: () => this.#stopped,
      ...(this.#deps.migrateStep && { step: this.#deps.migrateStep }),
    });
    if (result.ok) {
      this.#migration = null;
      this.#log(`The Offlane folder was updated to version ${to}.`);
      return true;
    }
    switch (result.why) {
      case 'password':
        this.#migration = { state: 'password', from, to };
        return false;
      case 'stopped':
        // Given up because Offlane is stopping: nothing went wrong, and the
        // next start makes it.
        this.#migration = { state: 'waiting', from, to };
        return false;
      default: {
        // This Mac's own disk filling as the copy from before was kept on
        // it is no fault of the folder's, and looking at the folder again
        // changes nothing: it waits for Try Again, or the next start.
        if (result.onThisMac) {
          this.#failedAt = { at, state: 'mac-full' };
          this.#migration = { state: 'mac-full', from, to };
          this.#log(
            'The Offlane folder couldn’t be updated: this Mac’s disk is full.',
          );
          return false;
        }
        // The disk's own fault (unplugged, full, refused) sets the folder's
        // state, and the update is made again when the folder is looked at
        // again; any other waits for Try Again.
        const state = result.fault ? stateOfFault(result.fault) : null;
        if (state) {
          this.#migration = null;
          throw new FolderError(result.fault as 'away');
        }
        this.#failedAt = { at, state: 'failed' };
        this.#migration = { state: 'failed', from, to };
        this.#log(
          `The Offlane folder couldn’t be updated: ${result.fault ?? 'failed'}.`,
        );
        return false;
      }
    }
  }

  /** The pair whose new form is `kind`, while this Offlane still writes
   *  its old form. */
  #pairOf(kind: Kind): FormPair | null {
    return activePair(
      this.#deps.pairs ?? PAIRS,
      kind,
      this.#deps.writtenBy ?? '0.0.0',
    );
  }

  /** The old form's file of one item, read and understood; null where
   *  there is none, or it can't be used. */
  async #readOlder(
    pair: FormPair,
    id: string,
  ): Promise<{
    relative: string;
    sealing: Sealing | undefined;
    loaded: Loaded;
    read: ReturnType<typeof readItem> | null;
  } | null> {
    const relative = filePath(pair.older, id);
    if (!relative || !this.#writable(pair.older)) return null;
    const sealing =
      KINDS[pair.older].locked && this.#key
        ? { key: this.#key, kind: pair.older, id }
        : undefined;
    const loaded = await this.#writer.load(relative, sealing);
    let read: ReturnType<typeof readItem> | null = null;
    if (loaded.status === 'ok' && loaded.text.length <= MAX_ITEM_BYTES) {
      try {
        read = readItem(
          JSON.parse(loaded.text),
          { kind: pair.older, id },
          CHAINS[pair.older],
        );
      } catch {
        read = null;
      }
    }
    return { relative, sealing, loaded, read };
  }

  /**
   * Takes in an item's old form where an older Offlane changed or made it
   * after this one last wrote it, and later than this Mac's copy changed.
   * Gives whether it was taken in; the new form is then written from it.
   */
  async #takeOlder(
    pair: FormPair,
    kind: FolderKind,
    id: string,
    mayTakeIn: () => Promise<boolean>,
  ): Promise<boolean> {
    try {
      const found = await this.#readOlder(pair, id);
      if (found?.read?.status !== 'ok') return false;
      const item = found.read.item;
      const mark = readPairMark(item.extra, { kind: pair.kind, id });
      const working = await kind.read(id);
      if (!olderWins({ changed: item.envelope.changed, mark }, working)) {
        return false;
      }
      let understood: Fields | null = null;
      try {
        understood = kind.check(id, pair.fromOlder(item.value));
      } catch {
        understood = null;
      }
      if (!understood || !(await mayTakeIn()) || this.#stopped) return false;
      await kind.takeIn(id, understood, item.envelope.changed);
      return true;
    } catch (error) {
      if (stateOfFault(faultOf(error))) throw error;
      // The old form can't be read now: the new one is what counts.
      return false;
    }
  }

  /**
   * Keeps an item's old form in step with its new one, while the pair is
   * still written: written from the new form, changing only the fields the
   * old one has, and deleted with it. A file of the old form a later
   * Offlane wrote, or one damaged, is left as it is.
   */
  async #keepOlder(
    kind: Kind,
    id: string,
    working: 'present' | 'absent' | 'deleted',
  ): Promise<void> {
    const pair = this.#pairOf(kind);
    const part = this.#kinds.get(kind);
    if (!pair || !part || working === 'absent') return;
    try {
      const found = await this.#readOlder(pair, id);
      if (!found) return;
      if (working === 'deleted') {
        await this.#writer.remove(found.relative);
        this.#hold(pair.older, id, false);
        return;
      }
      const now = await part.read(id);
      if (!now) return;
      if (found.loaded.status !== 'missing' && found.read?.status !== 'ok') {
        return;
      }
      const fields = olderToWrite(
        pair,
        { id, value: now.value, changed: now.changed },
        found.read?.status === 'ok' ? found.read.item : null,
      );
      if (!fields) return;
      const locked = KINDS[pair.older].locked;
      const text = textOf(fields, locked);
      if (found.loaded.status === 'ok' && found.loaded.text === text) return;
      await this.#writer.save(
        found.relative,
        text,
        found.sealing && {
          ...found.sealing,
          format: fields.format as number,
          needs: fields.needs as number,
        },
      );
      this.#hold(pair.older, id, true);
    } catch (error) {
      if (!this.#oneFile(error, pair.older, id)) throw error;
    }
  }

  async #readKey(): Promise<void> {
    const folder = this.#folder;
    this.#key = null;
    if (!folder || folder.keyLock === undefined || folder.keyLock === null) {
      this.#private = 'no-password';
      return;
    }
    const key = await this.#deps.macKey.read(folder.id).catch(() => null);
    // A key kept for a folder whose password lock now holds another key is
    // never used: what it sealed couldn't be opened anywhere else.
    if (key && keyFitsLock(key, folder.keyLock)) {
      this.#key = key;
      this.#private = 'saved';
    } else {
      this.#private = 'locked';
    }
  }

  /** Compares every part, after one snapshot of what will be taken in. */
  async #compareAll(): Promise<void> {
    const kinds = [...this.#kinds.values()].filter((kind) =>
      this.#writable(kind.kind),
    );
    const files = [...this.#files.values()].filter((file) =>
      this.#writable(file.file),
    );
    const opening = this.#openingHere();
    const opened = (part: Part) => opening?.left.includes(part) === true;
    const sides = new Map<
      FolderKind,
      { working: Set<string>; support: string[]; noted: Set<string> }
    >();
    for (const kind of kinds) {
      const found = await this.#sides(kind);
      // A part being opened is always compared: it was never in step.
      if (found && (opened(kind.kind) || !this.#passBy(kind.kind, found))) {
        sides.set(kind, found);
      }
    }
    const takingIn = [...sides].filter(
      ([kind, side]) =>
        opened(kind.kind) ||
        side.support.some(
          (id) =>
            !side.working.has(id) && !this.#deleted.get(kind.kind)?.has(id),
        ),
    );
    // A part that is one file is small, and whether it is taken in is
    // known only once it is read, so each is in the snapshot, which is
    // made only if something is taken in.
    const mayTakeIn = this.#snapshotOnce([
      ...takingIn.map(([kind]) => kind),
      ...files,
    ]);
    // An opening makes its snapshot first, always, of every part it
    // compares: this Mac's may give way to the folder's. Without one,
    // nothing is compared, and the next look tries again.
    const opens =
      [...sides.keys()].some((kind) => opened(kind.kind)) ||
      files.some((file) => opened(file.file));
    if (opens && !(await mayTakeIn())) return;
    for (const [kind, side] of sides) {
      await this.#compare(kind, side, mayTakeIn);
    }
    for (const file of files) {
      await this.#compareOne(file, mayTakeIn);
    }
    await this.#compareScripts();
    await this.#writeContents();
    this.#savedAt = this.#clock.now();
  }

  /**
   * Scripts, by their own rule: the folder is what counts, and the working
   * copy is what the launcher lists from it, read again now. Nothing is
   * ever written or deleted for one: a script the launcher can't use is
   * dropped from its list and counted as damaged, left for the person.
   */
  async #compareScripts(): Promise<void> {
    const part = this.#scripts;
    if (!part || this.#stopped || WRITES_NOTHING.has(this.#state)) return;
    let held: ScriptsHeld | null;
    try {
      held = await part.read();
    } catch {
      this.#log('The Offlane folder’s scripts couldn’t be read now.');
      return;
    }
    this.#scriptsDamaged.clear();
    if (!held) {
      this.#scriptFiles = null;
      return;
    }
    const support = new Map<string, 'same' | 'damaged'>();
    for (const name of held.listed) support.set(name, 'same');
    for (const name of held.unusable) support.set(name, 'damaged');
    const plan = planKind(
      { working: new Set(held.listed), deleted: new Set(), support },
      true,
    );
    for (const [name, action] of plan) {
      // A script is never written, taken in or deleted here: the folder
      // holds its only copy, and the launcher lists it from there.
      if (action === 'leave' || action === 'drop') {
        this.#scriptsDamaged.add(name);
      }
    }
    this.#scriptFiles = new Set(held.files).size;
  }

  async #compareKind(kind: FolderKind): Promise<void> {
    if (WRITES_NOTHING.has(this.#state)) return;
    if (!this.#writable(kind.kind)) return;
    const side = await this.#sides(kind);
    if (!side) return;
    const opening = this.#openingHere()?.left.includes(kind.kind) === true;
    if (opening || !this.#passBy(kind.kind, side)) {
      const mayTakeIn = this.#snapshotOnce([kind]);
      if (opening && !(await mayTakeIn())) return;
      await this.#compare(kind, side, mayTakeIn);
    }
    await this.#writeContents();
  }

  async #compareFile(file: FolderOneFile): Promise<void> {
    if (WRITES_NOTHING.has(this.#state)) return;
    if (!this.#writable(file.file)) return;
    const mayTakeIn = this.#snapshotOnce([file]);
    if (this.#openingHere()?.left.includes(file.file) && !(await mayTakeIn())) {
      return;
    }
    await this.#compareOne(file, mayTakeIn);
    await this.#writeContents();
  }

  /** What makes a snapshot of `parts` the first time something is about
   *  to be taken in, and says whether it was made. A file that is only left
   *  as it is (a later Offlane's, or damaged) makes none, so it can't push
   *  the snapshots that matter out of the few kept at every start. */
  #snapshotOnce(parts: (FolderKind | FolderOneFile)[]): () => Promise<boolean> {
    let made: Promise<boolean> | null = null;
    return () => (made ??= this.#snapshot(parts));
  }

  /** Whether a kind is in step with the folder and need not be compared
   *  now. Never while a deletion of it is waiting, as that must be made. */
  #passBy(
    kind: Kind,
    side: { working: Set<string>; support: string[]; noted: Set<string> },
  ): boolean {
    const inStep = this.#deps.inStep;
    const folder = this.#folder;
    if (!inStep || !folder) return false;
    // The old form of a kind in two forms may be changed by an older
    // Offlane, which this Mac's catalogue can't know of.
    if (this.#pairOf(kind)) return false;
    if (
      side.noted.size > 0 ||
      (this.#deleted.get(kind)?.size ?? 0) > 0 ||
      (this.#unnoted.get(kind)?.size ?? 0) > 0
    ) {
      return false;
    }
    try {
      // Copies, so the hook can only read what the owner holds.
      return (
        inStep.passBy(kind, folder.id, {
          working: new Set(side.working),
          support: [...side.support],
        }) === true
      );
    } catch {
      return false;
    }
  }

  /** What each side has of one kind; null where the working copy can't be
   *  read, as then nothing of it may be written or deleted. */
  async #sides(kind: FolderKind): Promise<{
    working: Set<string>;
    support: string[];
    noted: Set<string>;
  } | null> {
    // The deletions noted before the working copy is listed: only one of
    // these can have been made again by the time it was listed. One noted
    // later was made after the listing, which is then out of date for it.
    const noted = new Set(this.#deleted.get(kind.kind) ?? []);
    let working: Set<string>;
    try {
      working = new Set(await kind.list());
    } catch {
      this.#log(
        `The working copy of ${kind.kind} can’t be read, so it isn’t saved now.`,
      );
      return null;
    }
    // Only one piece of work runs at a time, so nothing is being written
    // now: what a stop left half-written is cleared away.
    await this.#writer.tidy(kind.kind);
    const listed = await this.#writer.list(kind.kind);
    if (listed.more) {
      this.#log(
        `The Offlane folder holds more ${kind.kind} files than are read.`,
      );
    }
    this.#held.set(kind.kind, new Set(listed.ids));
    return { working, support: listed.ids, noted };
  }

  async #compare(
    kind: FolderKind,
    side: { working: Set<string>; support: string[]; noted: Set<string> },
    mayTakeIn: () => Promise<boolean>,
  ): Promise<void> {
    const deleted = this.#deleted.get(kind.kind) ?? new Set<string>();
    const unnoted = this.#unnoted.get(kind.kind);
    const ids = new Set([...side.working, ...deleted, ...side.support]);
    // An item an older Offlane made in the old form only is taken in too.
    const pair = this.#pairOf(kind.kind);
    if (pair && this.#writable(pair.older)) {
      await this.#writer.tidy(pair.older);
      const older = await this.#writer.list(pair.older);
      this.#held.set(pair.older, new Set(older.ids));
      for (const id of older.ids) ids.add(id);
    }
    for (const id of ids) {
      if (this.#stopped) return;
      // Deleted since the working copy was listed: the listing is out of
      // date for it, and the deletion is the newer of the two.
      // The note is looked at as it is now, as one may be made meanwhile.
      const noted = this.#deleted.get(kind.kind)?.has(id) ?? false;
      const listed = side.working.has(id) && (side.noted.has(id) || !noted);
      const working = listed ? 'present' : noted ? 'deleted' : 'absent';
      // Deleted by the person but not noted yet: neither taken back in
      // nor deleted until it is noted.
      if (working === 'absent' && unnoted?.has(id)) continue;
      const target = this.#targetOf(kind.kind, id);
      if (!target) continue;
      const key = keyOf(kind.kind, id);
      const waited = this.#waiting.get(key);
      try {
        // Made again since it was deleted: the note is let go, so the file
        // is never deleted for it later.
        if (working === 'present' && noted) {
          await this.#unnote(kind.kind, id);
        }
        // A change an older Offlane made to the old form is taken in
        // first, so the new form is written from it.
        let now: 'present' | 'absent' | 'deleted' = working;
        if (
          pair &&
          working !== 'deleted' &&
          (await this.#takeOlder(pair, kind, id, mayTakeIn))
        ) {
          now = 'present';
        }
        // The old form goes first on a deletion, while it is still noted.
        if (pair && now === 'deleted') {
          await this.#keepOlder(kind.kind, id, now);
        }
        await this.#settle(target, now, mayTakeIn);
        if (pair && now !== 'deleted') {
          await this.#keepOlder(kind.kind, id, now);
        }
      } catch (error) {
        if (!this.#oneFile(error, kind.kind, id)) throw error;
      }
      // A change waiting for this item was just written with it, unless it
      // was made while the file was being written, as it then waits anew.
      if (working !== 'absent' && this.#waiting.get(key) === waited) {
        this.#waiting.delete(key);
      }
    }
    if (!this.#stopped) await this.#openedPart(kind.kind);
  }

  /** Compares a part that is one file. */
  async #compareOne(
    file: FolderOneFile,
    mayTakeIn: () => Promise<boolean>,
  ): Promise<void> {
    if (this.#stopped) return;
    await this.#writer.tidy(file.file);
    const key = keyOf(file.file, WHOLE);
    const waited = this.#waiting.get(key);
    try {
      await this.#settle(this.#fileTarget(file), 'ask', mayTakeIn);
    } catch (error) {
      if (!this.#oneFile(error, file.file, WHOLE)) throw error;
    }
    if (this.#waiting.get(key) === waited) this.#waiting.delete(key);
    if (!this.#stopped) await this.#openedPart(file.file);
  }

  /** A snapshot of the working copy of `parts`, before anything is taken
   *  into it. False, and nothing is taken in, if it couldn't be made. */
  async #snapshot(parts: (FolderKind | FolderOneFile)[]): Promise<boolean> {
    const items = async function* (): AsyncGenerator<SnapshotItem> {
      for (const part of parts) {
        if ('file' in part) {
          const item = await part.read();
          if (item) {
            yield { kind: part.file, id: WHOLE, text: JSON.stringify(item) };
          }
          continue;
        }
        for (const id of await part.list()) {
          const item = await part.read(id);
          if (!item) continue;
          yield { kind: part.kind, id, text: JSON.stringify(item) };
        }
      }
    };
    try {
      await makeSnapshot(
        this.#deps.notes,
        this.#deps.sealer,
        items(),
        this.#clock.now,
      );
      return true;
    } catch {
      this.#log(
        'A snapshot couldn’t be made, so nothing was taken in from the Offlane folder.',
      );
      return false;
    }
  }

  // ---- contents.json

  /**
   * Writes `contents.json` again with what each part holds now: written
   * only if a count changed. A fault of this file alone is logged, as
   * nothing relies on it; one of the whole folder stops the work, as for
   * any file.
   */
  async #writeContents(): Promise<void> {
    if (WRITES_NOTHING.has(this.#state) || this.#stopped) return;
    try {
      if (this.#contents === undefined) {
        const loaded = await this.#writer.load(CONTENTS_PATH);
        let raw: unknown = null;
        if (loaded.status === 'ok' && loaded.text.length <= MAX_ITEM_BYTES) {
          try {
            raw = JSON.parse(loaded.text);
          } catch {
            raw = null;
          }
        }
        this.#contents = withinDepth(raw) ? raw : null;
      }
      const counts = new Map<string, number>();
      for (const [part, ids] of this.#held) {
        counts.set(contentsName(part), ids.size);
      }
      if (this.#scriptFiles !== null) counts.set(SCRIPTS, this.#scriptFiles);
      const fields = contentsFile(this.#contents, counts);
      await this.#writer.save(CONTENTS_PATH, textOf(fields, false));
      this.#contents = fields;
    } catch (error) {
      if (stateOfFault(faultOf(error))) throw error;
      this.#log(
        `What the Offlane folder holds couldn’t be noted in it: ${faultOf(error)}.`,
      );
    }
  }

  // ---- One file

  /** Whether `error` was a fault of one file alone, which is then counted
   *  as damaged and logged; false for one of the whole folder. */
  #oneFile(error: unknown, part: Part, id: string): boolean {
    // Refused as the owner stopped: nothing is wrong with the file.
    if (this.#stopped) return true;
    const fault = faultOf(error);
    if (stateOfFault(fault)) return false;
    this.#damaged.add(keyOf(part, id));
    this.#log(`A ${part} couldn’t be saved to the Offlane folder: ${fault}.`);
    return true;
  }

  /** The file of `part` and `id`, as the owner settles it; null where the
   *  part hasn't joined or the id can't name a file. */
  #targetOf(part: Part, id: string): Target | null {
    if (isOneFile(part)) {
      const file = this.#files.get(part);
      return file && id === WHOLE ? this.#fileTarget(file) : null;
    }
    const kind = this.#kinds.get(part);
    return kind ? this.#itemTarget(kind, id) : null;
  }

  #itemTarget(kind: FolderKind, id: string): Target | null {
    const relative = filePath(kind.kind, id);
    if (!relative) return null;
    const chain = CHAINS[kind.kind];
    const next = (now: WorkingItem) => ({
      kind: kind.kind,
      id,
      value: now.value,
      changed: now.changed,
    });
    return {
      part: kind.kind,
      id,
      relative,
      sealedAs: { kind: kind.kind, id },
      working: () => kind.read(id),
      parse: (raw) => {
        const read = readItem(raw, { kind: kind.kind, id }, chain);
        if (read.status !== 'ok') return { status: read.status };
        const item = read.item;
        return {
          status: 'ok',
          value: item.value,
          changed: item.envelope.changed,
          write: (understood, now) =>
            itemToWrite({ item, understood }, next(now), chain),
        };
      },
      fresh: (now) => itemToWrite(null, next(now), chain),
      check: (value) => kind.check(id, value),
      takeIn: (value, changed) => kind.takeIn(id, value, changed),
      copy: async (copyId, value, changed) => {
        // Taken in already, by an opening that was stopped before it was
        // done: kept as it is, as it may have been changed here since.
        if ((await kind.read(copyId)) !== null) return;
        const checked = kind.check(copyId, value);
        if (!checked) throw new Error('Not an item.');
        await kind.takeIn(copyId, checked, changed);
      },
    };
  }

  #fileTarget(file: FolderOneFile): Target {
    const chain = FILE_CHAINS[file.file];
    const next = (now: WorkingItem) => ({
      file: file.file,
      value: now.value,
      changed: now.changed,
    });
    return {
      part: file.file,
      id: WHOLE,
      relative: oneFilePath(file.file),
      sealedAs: sealedName(file.file),
      working: () => file.read(),
      parse: (raw) => {
        const found = readOneFile(raw, file.file, chain);
        if (found.status !== 'ok') return { status: found.status };
        const read = found.read;
        return {
          status: 'ok',
          value: read.value,
          changed: read.changed,
          write: (understood, now) =>
            oneFileToWrite({ read, understood }, next(now), chain),
        };
      },
      fresh: (now) => oneFileToWrite(null, next(now), chain),
      check: (value) => file.check(value),
      takeIn: (value, changed, how) => file.takeIn(value, changed, how),
    };
  }

  /** The sealing for a file, or undefined for a readable one. */
  #sealing(target: Target): Sealing | undefined {
    if (!isLocked(target.part)) return undefined;
    if (!this.#key) throw new Error('No key.');
    return { key: this.#key, ...target.sealedAs };
  }

  /** One file read and understood. */
  #understand(
    target: Target,
    loaded: Loaded,
  ): {
    support: SupportItem;
    parsed?: Extract<Parsed, { status: 'ok' }>;
    understood?: Fields;
  } {
    if (loaded.status === 'missing') return { support: 'absent' };
    if (loaded.status === 'newer') return { support: 'newer' };
    if (loaded.status === 'bad' || loaded.text.length > MAX_ITEM_BYTES) {
      return { support: 'damaged' };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(loaded.text);
    } catch {
      return { support: 'damaged' };
    }
    const parsed = target.parse(raw);
    if (parsed.status === 'newer') return { support: 'newer' };
    if (parsed.status === 'bad') return { support: 'damaged' };
    let understood: Fields | null = null;
    try {
      understood = target.check(parsed.value);
    } catch {
      understood = null;
    }
    if (!understood) return { support: 'damaged', parsed };
    return { support: 'differs', parsed, understood };
  }

  /**
   * Brings one file in line with the working copy, by the rules in
   * shared/folder/copies.ts. `working` is whether the working copy has it,
   * lacks it, or the person deleted it here; `ask` reads the working copy
   * to know, for a part that is one file.
   */
  async #settle(
    target: Target,
    asked: 'present' | 'absent' | 'deleted' | 'ask',
    mayTakeIn: () => Promise<boolean> = async () => false,
  ): Promise<void> {
    const { relative } = target;
    const name = keyOf(target.part, target.id);
    const sealing = this.#sealing(target);
    const loaded = await this.#writer.load(relative, sealing);
    const found = this.#understand(target, loaded);

    let working: 'present' | 'absent' | 'deleted' =
      asked === 'ask' ? 'present' : asked;
    let now: WorkingItem | null = null;
    if (working === 'present') {
      try {
        now = await target.working();
      } catch {
        // The working copy can't be read now: nothing is written or
        // deleted for it, and the next comparison looks again.
        return;
      }
      if (!now) {
        // A part that is one file and that the working copy has none of
        // yet is taken from the folder. An item gone from the working copy
        // since it was listed, without a deletion by the person, is left
        // for the next comparison, which takes it back.
        if (asked !== 'ask') return;
        working = 'absent';
      }
    }
    let text: string | null = null;
    let fields: Fields | null = null;
    let support = found.support;
    if (working === 'present' && now) {
      fields =
        found.parsed && found.understood
          ? found.parsed.write(found.understood, now)
          : target.fresh(now);
      if (fields) {
        text = textOf(fields, isLocked(target.part));
        if (loaded.status === 'ok' && loaded.text === text) support = 'same';
      } else {
        support = 'newer';
      }
    }

    const action = decideItem(working, support);
    if (
      action === 'write' &&
      now &&
      found.parsed &&
      found.understood &&
      this.#openingHere()?.left.includes(target.part) &&
      (await this.#clash(target, found.understood, found.parsed.changed, now))
    ) {
      // Both hold it, the two differ, and the folder's was taken in as the
      // person chose: its file is left as it is.
      this.#newer.delete(name);
      this.#damaged.delete(name);
      this.#missing.delete(name);
      this.#hold(target.part, target.id, true);
      return;
    }
    this.#newer.delete(name);
    this.#damaged.delete(name);
    // Said only of a part that is one file, as compared now: nothing of it
    // in the folder, and nothing written for it.
    if (isOneFile(target.part) && support === 'absent' && action !== 'write') {
      this.#missing.add(name);
    } else {
      this.#missing.delete(name);
    }
    switch (action) {
      case 'none':
        break;
      case 'leave':
        if (support === 'newer') this.#newer.add(name);
        else this.#damaged.add(name);
        break;
      case 'write': {
        if (text === null || fields === null) break;
        await this.#writer.save(
          relative,
          text,
          sealing && {
            ...sealing,
            format: fields.format as number,
            needs: fields.needs as number,
          },
        );
        this.#savedAt = this.#clock.now();
        this.#written.set(name, this.#savedAt);
        break;
      }
      case 'delete':
        await this.#writer.remove(relative);
        this.#savedAt = this.#clock.now();
        break;
      case 'take-in': {
        if (!found.parsed || !found.understood) break;
        // Never without a snapshot of the working copy first.
        if (!(await mayTakeIn()) || this.#stopped) break;
        await target.takeIn(found.understood, found.parsed.changed);
        break;
      }
      case 'drop':
        // Only for scripts, which are settled apart (#compareScripts).
        break;
    }
    this.#hold(
      target.part,
      target.id,
      action === 'write' || (action !== 'delete' && support !== 'absent'),
    );
    // With a deletion, the file is gone now, or there was none, or it is a
    // later Offlane's, which this one never deletes and leaves whole: in
    // each case the note is let go. A damaged file is deleted like any
    // other; when the delete fails, the throw comes before this, so the
    // note is kept and the delete is tried again later.
    if (working === 'deleted') {
      await this.#unnote(target.part as Kind, target.id);
    }
  }

  /**
   * One thing both this Mac and the folder hold, while the folder is being
   * opened, as the person chose. Gives true where the folder's file is to
   * be left as it is, as the folder's was taken in. Gives false where this
   * Mac's is to be written, as for any change made here; with Keep Both,
   * the folder's is first taken in beside it as a copy. The opening's
   * snapshot was made before anything was compared.
   */
  async #clash(
    target: Target,
    theirs: Fields,
    changed: number,
    now: WorkingItem,
  ): Promise<boolean> {
    // Nothing differs but when each side last changed it: written as
    // usual.
    if (sameValue(theirs, now.value)) return false;
    const opening = this.#openingHere();
    if (!opening || this.#stopped) return false;
    const action = decideClash(target.part, opening.clash, opening.setUpLike);
    switch (action) {
      case 'write':
        return false;
      case 'take-in': {
        if (target.part === 'thisMac') {
          // This Mac's own file in the folder: there is nothing to set this
          // Mac up from, and its own is saved.
          if (theirs.mac === (await this.#thisMac())) return false;
          await target.takeIn(theirs, changed, {
            replace: true,
            otherMac: true,
          });
          return true;
        }
        await target.takeIn(
          theirs,
          changed,
          isOneFile(target.part) ? { replace: true } : undefined,
        );
        return true;
      }
      case 'join':
        await target.takeIn(theirs, changed, { join: true });
        return true;
      case 'copy': {
        if (!target.copy) return false;
        // The same copy each time, so an opening stopped before this Mac's
        // was written over the folder's never makes a second one when it
        // carries on.
        const id = copyIdOf(opening.folder, target.part, target.id, changed);
        await target.copy(id, theirs, changed);
        // Saved to the folder in a moment, as anything made here is.
        this.#wait(target.part, id, this.#clock.now());
        return false;
      }
    }
  }

  /** Notes whether the folder holds a file, for `contents.json`. A kind not
   *  listed yet isn't counted, so a count is never of a part in part. */
  #hold(part: Part, id: string, held: boolean): void {
    let ids = this.#held.get(part);
    if (!ids) {
      if (!isOneFile(part)) return;
      this.#held.set(part, (ids = new Set()));
    }
    if (held) ids.add(id);
    else ids.delete(id);
  }

  // ---- Notes of deletions, on this Mac

  #notedCount(): number {
    let count = 0;
    for (const ids of this.#deleted.values()) count += ids.size;
    return count;
  }

  async #unnote(kind: Kind, id: string): Promise<void> {
    const ids = this.#deleted.get(kind);
    if (!ids?.delete(id)) return;
    if (ids.size === 0) this.#deleted.delete(kind);
    this.#promote();
    await this.#saveNotes();
  }

  /** Notes the deletions there wasn't room for, while there is now, and
   *  makes each due at once: the next save of the note keeps them. */
  #promote(): void {
    for (const [kind, ids] of this.#unnoted) {
      for (const id of ids) {
        if (this.#notedCount() >= this.#maxNoted) return;
        ids.delete(id);
        let noted = this.#deleted.get(kind);
        if (!noted) this.#deleted.set(kind, (noted = new Set()));
        noted.add(id);
        this.#wait(kind, id, this.#clock.now());
      }
      if (ids.size === 0) this.#unnoted.delete(kind);
    }
  }

  async #readNotes(folderId: string): Promise<Map<Kind, Set<string>>> {
    const notes = new Map<Kind, Set<string>>();
    const file = path.join(this.#deps.notes, DELETIONS_FILE);
    let text: string;
    try {
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_NOTE_BYTES) return notes;
        text = await handle.readFile('utf8');
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      return notes;
    }
    let found: unknown;
    try {
      found = JSON.parse(text);
    } catch {
      this.#log('The note of deletions to save isn’t whole.');
      return notes;
    }
    if (typeof found !== 'object' || found === null) return notes;
    const { v, folder, items } = found as Record<string, unknown>;
    // A note made before any folder was opened is the folder's in use.
    if (
      v !== 1 ||
      (folder !== folderId && folder !== null) ||
      typeof items !== 'object' ||
      items === null
    ) {
      return notes;
    }
    let count = 0;
    for (const [kind, ids] of Object.entries(items)) {
      if (!Object.hasOwn(KINDS, kind) || !Array.isArray(ids)) continue;
      const set = new Set<string>();
      for (const id of ids) {
        if (count >= this.#maxNoted) break;
        if (isItemId(kind as Kind, id)) {
          set.add(id);
          count += 1;
        }
      }
      if (set.size > 0) notes.set(kind as Kind, set);
    }
    return notes;
  }

  /** Writes the note as it is now, after any write of it under way. */
  #saveNotes(): Promise<void> {
    const next = this.#notesQueue.then(() => this.#writeNotes());
    this.#notesQueue = next.catch(() => {});
    return next;
  }

  /** Writes the note whole, beside the old one first, then swapped in. */
  async #writeNotes(): Promise<void> {
    const dir = this.#deps.notes;
    const file = path.join(dir, DELETIONS_FILE);
    if (this.#deleted.size === 0) {
      await rm(file, { force: true });
      return;
    }
    const items = Object.fromEntries(
      [...this.#deleted].map(([kind, ids]) => [kind, [...ids]]),
    );
    const text = JSON.stringify({
      v: 1,
      folder: this.#folder?.id ?? null,
      items,
    });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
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
      // Not the folder's fault: the note is on this Mac.
      throw new FolderError('failed', { cause: error });
    }
  }
}
