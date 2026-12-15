// SPDX-License-Identifier: GPL-3.0-or-later
// The one owner of the Offlane folder: nothing else in the core writes to it.
//
// Each kind of thing joins through one small interface (FolderKind): list
// what the working copy has, read one item, check one read from the folder,
// and take one in. The owner is told when an item changes or is deleted,
// waits a moment after the last change (shared/folder/saving.ts), and writes
// that item's file; a file is written only if what it holds changed. At
// start, and whenever the folder comes back, it compares the two copies item
// by item, by the rules in shared/folder/copies.ts: a change made here is
// written, a file is deleted only for a deletion the person made here, and
// an item the working copy lacks is taken back from the folder, after a
// snapshot of the working copy.
//
// Deletions are noted on this Mac before they are acted on, and the note is
// kept until each file is gone, so a stop at any moment can't bring a
// deleted item back. Changes need no note: the next start's comparison
// finds whatever wasn't written.
//
// Every read and write is handed to a FolderWriter, which in the app does
// them on a thread of its own, so a slow or unplugged disk never holds up
// the core's main thread. A fault that is the whole folder's (unplugged,
// full, refused) changes the folder's state and stops writing; the folder
// is looked at again a while later, and everything is compared again then.
//
// The folder's path is always given: nothing here has a default place, so
// no test can reach a real Offlane folder. No Electron import.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  folderUse,
  type SupportItem,
  type WorkingCopy,
  decideItem,
} from '../../shared/folder/copies';
import { type Fields, MAX_ITEM_BYTES } from '../../shared/folder/envelope';
import {
  CHAINS,
  itemToWrite,
  type ReadItem,
  readItem,
} from '../../shared/folder/forms';
import {
  isItemId,
  itemPath,
  KINDS,
  type Kind,
} from '../../shared/folder/kinds';
import {
  isDay,
  isItemId as isFileId,
  SUPPORT,
  SUPPORT_FILES,
} from '../../shared/folder/layout';
import {
  claimFolderFile,
  type FolderFile,
  type FolderState,
  LOOK_AGAIN_MS,
  LOOKED_AT_AGAIN,
  type PrivateState,
  QUIT_SAVE_MS,
  readFolderFile,
  saveWait,
  stateAtStart,
  stateOfFault,
  WRITES_NOTHING,
} from '../../shared/folder/saving';
import { decideVersion, readVersionFile } from '../../shared/folder/version';
import type { KeySealer } from '../launcher/db';
import type { Clock } from '../launcher/scheduler';
import { FolderError, faultOf } from './disk';
import { keyFitsLock } from './key';
import type { MacFolderKey } from './macKey';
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

/** How the folder stands, for Settings. */
export interface FolderStatus {
  state: FolderState;
  /** Whether what is private is saved. */
  private: PrivateState;
  /** When something was last written (ms), or null. */
  savedAt: number | null;
  /** Changes not yet written. */
  waiting: number;
  /** Files that need a newer Offlane: left whole, and not taken in. */
  newer: number;
  /** Files that couldn't be read or used, and nothing here could replace:
   *  left as they are. */
  damaged: number;
}

export interface FolderSaverDeps {
  /** The Offlane folder. Always given; there is no default. */
  root: string;
  /** The core's own folder for its notes on the Offlane folder, on this
   *  Mac: deletions still to make, and snapshots. Never in the folder. */
  notes: string;
  writer: FolderWriter;
  /** This Mac's id (./thisMac.ts). */
  macId: () => Promise<string>;
  /** The folder's key as this Mac keeps it (./macKey.ts). */
  macKey: Pick<MacFolderKey, 'read'>;
  /** Wraps snapshots' keys: this Mac's Keychain in the app. */
  sealer: KeySealer;
  /** Whether the working copy as a whole can be read. */
  workingCopy?: () => WorkingCopy;
  clock?: Clock;
  log?: (line: string) => void;
}

/** The note of deletions still to make, in the notes folder. */
export const DELETIONS_FILE = 'deleted.json';
/** The most deletions noted: far more than are ever waiting. */
const MAX_NOTED = 100_000;
const MAX_NOTE_BYTES = 16 * 1024 * 1024;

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

/** An item's file as text: readable ones laid out for a person to read,
 *  locked ones as small as they can be. */
const textOf = (fields: Fields, locked: boolean) =>
  locked ? JSON.stringify(fields) : `${JSON.stringify(fields, null, 2)}\n`;

const keyOf = (kind: Kind, id: string) => `${kind}\u0000${id}`;

export class FolderSaver {
  readonly #deps: FolderSaverDeps;
  readonly #clock: Clock;
  readonly #kinds = new Map<Kind, FolderKind>();
  /** Changes and deletions waiting, by kind and id, with when each is due. */
  readonly #waiting = new Map<
    string,
    { kind: Kind; id: string; due: number }
  >();
  /** Deletions noted, by kind: kept on this Mac until each file is gone. */
  #deleted = new Map<Kind, Set<string>>();
  readonly #newer = new Set<string>();
  readonly #damaged = new Set<string>();
  readonly #listeners = new Set<(status: FolderStatus) => void>();

  #state: FolderState = 'none';
  #private: PrivateState = 'no-password';
  #savedAt: number | null = null;
  #folder: FolderFile | null = null;
  #key: Buffer | null = null;
  #macId: string | null = null;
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
  }

  /** A kind joins the folder. Joined after the start, it is compared at
   *  once. */
  join(kind: FolderKind): void {
    if (this.#kinds.has(kind.kind)) throw new Error('That kind has joined.');
    this.#kinds.set(kind.kind, kind);
    if (this.#started) {
      this.#run(() => this.#compareKind(kind)).catch(() => {});
    }
  }

  status(): FolderStatus {
    return {
      state: this.#state,
      private: this.#private,
      savedAt: this.#savedAt,
      waiting: this.#waiting.size,
      newer: this.#newer.size,
      damaged: this.#damaged.size,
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
      const own = await this.#readOwnFile();
      if (!own) return;
      await this.#claim(own.raw);
      await this.#open();
    });
  }

  /** The folder's key may have come to this Mac, or gone: what is private
   *  is compared again. */
  keyChanged(): Promise<void> {
    return this.start();
  }

  /** An item changed in the working copy. Its file is written a moment
   *  after its last change. */
  changed(kind: Kind, id: string): void {
    if (this.#stopped || !this.#kinds.has(kind) || !isItemId(kind, id)) return;
    // Made again since it was deleted: it is no longer to be deleted.
    if (this.#deleted.get(kind)?.has(id)) {
      this.#unnote(kind, id).catch(() => {
        this.#log('The note of a deletion couldn’t be changed on this Mac.');
      });
    }
    this.#wait(kind, id, this.#clock.now() + saveWait(kind));
  }

  /** An item was deleted in Offlane by the person. The deletion is noted on
   *  this Mac before this settles, and its file goes a moment later. */
  async deleted(kind: Kind, id: string): Promise<void> {
    if (this.#stopped || !this.#kinds.has(kind) || !isItemId(kind, id)) return;
    let ids = this.#deleted.get(kind);
    if (!ids) this.#deleted.set(kind, (ids = new Set()));
    if (!ids.has(id)) {
      if (this.#notedCount() >= MAX_NOTED) {
        this.#log('Too many deletions are waiting to be saved.');
      } else {
        ids.add(id);
        // Never thrown to whoever deleted it: the deletion is still made
        // in a moment, only not kept noted across a stop.
        await this.#saveNotes().catch(() => {
          this.#log('The note of a deletion couldn’t be kept on this Mac.');
        });
      }
    }
    this.#wait(kind, id, this.#clock.now() + saveWait(kind));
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
    await Promise.race([saving.catch(() => {}), timeUp]);
    cancel();
    this.#stopped = true;
    this.#cancelTimer?.();
    this.#cancelLook?.();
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

  /** Whether an item of `kind` can be written now: one that is locked only
   *  once the folder's key is here. */
  #writable(kind: Kind): boolean {
    return !KINDS[kind].locked || this.#key !== null;
  }

  #wait(kind: Kind, id: string, due: number): void {
    // What is private isn't kept waiting without the key: everything is
    // compared when the key comes, and a deletion is noted meanwhile.
    if (!this.#writable(kind)) return;
    this.#waiting.set(keyOf(kind, id), { kind, id, due });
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
      if (each.due < first && this.#writable(each.kind)) first = each.due;
    }
    if (first === Infinity) return;
    const ms = Math.max(0, first - this.#clock.now());
    this.#cancelTimer = this.#clock.wait(ms, () => {
      this.#cancelTimer = null;
      this.#run(() => this.#flush()).catch(() => {});
    });
  }

  /** Writes every item whose wait is over. */
  async #flush(): Promise<void> {
    try {
      if (WRITES_NOTHING.has(this.#state)) return;
      const now = this.#clock.now();
      const due = [...this.#waiting.values()]
        .filter((each) => each.due <= now)
        .sort((a, b) => a.due - b.due);
      for (const each of due) {
        if (this.#stopped) return;
        const kind = this.#kinds.get(each.kind);
        // A locked kind waits for the key, and stays waiting.
        if (!kind || !this.#writable(each.kind)) continue;
        const key = keyOf(each.kind, each.id);
        // Taken off before it is written, so a change made meanwhile
        // waits again; put back if the folder stops the write.
        const was = this.#waiting.get(key);
        if (was !== each) continue;
        this.#waiting.delete(key);
        try {
          const noted = this.#deleted.get(each.kind)?.has(each.id) ?? false;
          await this.#settle(kind, each.id, noted ? 'deleted' : 'present');
        } catch (error) {
          // A fault of the whole folder stops the rest, which waits for it
          // to be back; one of this file alone is counted, and the file is
          // tried again at its next change or the next start.
          if (!this.#oneFile(error, kind.kind, each.id)) {
            if (!this.#waiting.has(key)) this.#waiting.set(key, each);
            throw error;
          }
        }
      }
    } finally {
      this.#schedule();
    }
  }

  // ---- Opening and comparing

  /** The folder's own file, read as untrusted. Null where the folder isn't
   *  usable, its state then set. */
  async #readOwnFile(): Promise<{
    file: FolderFile;
    raw: Record<string, unknown>;
  } | null> {
    const loaded = await this.#deps.writer.load(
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
    const text = `${JSON.stringify(claimFolderFile(raw, macId), null, 2)}\n`;
    await this.#deps.writer.save(`${SUPPORT}/${SUPPORT_FILES.folder}`, text);
  }

  async #thisMac(): Promise<string> {
    this.#macId ??= await this.#deps.macId();
    return this.#macId;
  }

  async #open(): Promise<void> {
    this.#cancelLook?.();
    this.#cancelLook = null;
    const check = await this.#deps.writer.check();
    const state = stateAtStart(
      check.state === 'ready'
        ? {
            check: 'ready',
            version: decideVersion(readVersionFile(check.version)),
          }
        : { check: check.state },
    );
    if (state !== 'ready') return this.#setState(state);
    const own = await this.#readOwnFile();
    if (!own) return;
    const thisMac = await this.#thisMac();
    const use = folderUse({
      usedBy: own.file.usedBy,
      thisMac,
      workingCopy: this.#deps.workingCopy?.() ?? 'ok',
    });
    if (use.action === 'elsewhere') return this.#setState('elsewhere');
    if (use.action === 'offer-restore') return this.#setState('restore');
    if (own.file.usedBy === null) await this.#claim(own.raw);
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
      this.#folder = own.file;
      await this.#saveNotes();
    }
    this.#folder = own.file;
    await this.#readKey();
    this.#setState(this.#private === 'locked' ? 'locked' : 'ready');
    await this.#compareAll();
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

  /** Compares every kind, after one snapshot of what will be taken in. */
  async #compareAll(): Promise<void> {
    const kinds = [...this.#kinds.values()].filter(
      (kind) => !KINDS[kind.kind].locked || this.#key,
    );
    const sides = new Map<
      FolderKind,
      { working: Set<string>; support: string[] }
    >();
    for (const kind of kinds) {
      const found = await this.#sides(kind);
      if (found) sides.set(kind, found);
    }
    const takingIn = [...sides].filter(([kind, side]) =>
      side.support.some(
        (id) => !side.working.has(id) && !this.#deleted.get(kind.kind)?.has(id),
      ),
    );
    const mayTakeIn = this.#snapshotOnce(takingIn.map(([kind]) => kind));
    for (const [kind, side] of sides) {
      await this.#compare(kind, side, mayTakeIn);
    }
    this.#savedAt = this.#clock.now();
  }

  async #compareKind(kind: FolderKind): Promise<void> {
    if (WRITES_NOTHING.has(this.#state)) return;
    if (KINDS[kind.kind].locked && !this.#key) return;
    const side = await this.#sides(kind);
    if (!side) return;
    await this.#compare(kind, side, this.#snapshotOnce([kind]));
  }

  /** What makes a snapshot of `kinds` the first time something is about to
   *  be taken in, and says whether it was made. A file that is only left
   *  as it is (a later Offlane's, or damaged) makes none, so it can't push
   *  the snapshots that matter out of the few kept at every start. */
  #snapshotOnce(kinds: FolderKind[]): () => Promise<boolean> {
    let made: Promise<boolean> | null = null;
    return () => (made ??= this.#snapshot(kinds));
  }

  /** What each side has of one kind; null where the working copy can't be
   *  read, as then nothing of it may be written or deleted. */
  async #sides(
    kind: FolderKind,
  ): Promise<{ working: Set<string>; support: string[] } | null> {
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
    await this.#deps.writer.tidy(kind.kind);
    const listed = await this.#deps.writer.list(kind.kind);
    if (listed.more) {
      this.#log(
        `The Offlane folder holds more ${kind.kind} files than are read.`,
      );
    }
    return { working, support: listed.ids };
  }

  async #compare(
    kind: FolderKind,
    side: { working: Set<string>; support: string[] },
    mayTakeIn: () => Promise<boolean>,
  ): Promise<void> {
    const deleted = this.#deleted.get(kind.kind) ?? new Set<string>();
    const ids = new Set([...side.working, ...deleted, ...side.support]);
    for (const id of ids) {
      if (this.#stopped) return;
      const working = side.working.has(id)
        ? 'present'
        : deleted.has(id)
          ? 'deleted'
          : 'absent';
      const key = keyOf(kind.kind, id);
      const waited = this.#waiting.get(key);
      try {
        // Made again since it was deleted: the note is let go, so the file
        // is never deleted for it later.
        if (working === 'present' && deleted.has(id)) {
          await this.#unnote(kind.kind, id);
        }
        await this.#settle(kind, id, working, mayTakeIn);
      } catch (error) {
        if (!this.#oneFile(error, kind.kind, id)) throw error;
      }
      // A change waiting for this item was just written with it, unless it
      // was made while the file was being written, as it then waits anew.
      if (working !== 'absent' && this.#waiting.get(key) === waited) {
        this.#waiting.delete(key);
      }
    }
  }

  /** A snapshot of the working copy of `kinds`, before anything is taken
   *  into it. False, and nothing is taken in, if it couldn't be made. */
  async #snapshot(kinds: FolderKind[]): Promise<boolean> {
    const items = async function* (): AsyncGenerator<SnapshotItem> {
      for (const kind of kinds) {
        for (const id of await kind.list()) {
          const item = await kind.read(id);
          if (!item) continue;
          yield { kind: kind.kind, id, text: JSON.stringify(item) };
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

  // ---- One item

  /** Whether `error` was a fault of one item's file alone, which is then
   *  counted as damaged and logged; false for one of the whole folder. */
  #oneFile(error: unknown, kind: Kind, id: string): boolean {
    const fault = faultOf(error);
    if (stateOfFault(fault)) return false;
    this.#damaged.add(keyOf(kind, id));
    this.#log(`A ${kind} couldn’t be saved to the Offlane folder: ${fault}.`);
    return true;
  }

  /** The sealing for an item of `kind`, or undefined for a readable one. */
  #sealing(kind: Kind, id: string): Sealing | undefined {
    if (!KINDS[kind].locked) return undefined;
    if (!this.#key) throw new Error('No key.');
    return { key: this.#key, kind, id };
  }

  /** One file read and understood. */
  #understand(
    kind: FolderKind,
    id: string,
    loaded: Loaded,
  ): { support: SupportItem; item?: ReadItem; understood?: Fields } {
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
    const read = readItem(raw, { kind: kind.kind, id }, CHAINS[kind.kind]);
    if (read.status === 'newer') return { support: 'newer' };
    if (read.status === 'bad') return { support: 'damaged' };
    let understood: Fields | null = null;
    try {
      understood = kind.check(id, read.item.value);
    } catch {
      understood = null;
    }
    if (!understood) return { support: 'damaged', item: read.item };
    return { support: 'differs', item: read.item, understood };
  }

  /**
   * Brings one item's file in line with the working copy, by the rules in
   * shared/folder/copies.ts. `working` is whether the working copy has it,
   * lacks it, or the person deleted it here.
   */
  async #settle(
    kind: FolderKind,
    id: string,
    working: 'present' | 'absent' | 'deleted',
    mayTakeIn: () => Promise<boolean> = async () => false,
  ): Promise<void> {
    const relative = filePath(kind.kind, id);
    if (!relative) return;
    const name = keyOf(kind.kind, id);
    const sealing = this.#sealing(kind.kind, id);
    const loaded = await this.#deps.writer.load(relative, sealing);
    const found = this.#understand(kind, id, loaded);

    let now: WorkingItem | null = null;
    if (working === 'present') {
      try {
        now = await kind.read(id);
      } catch {
        // The working copy can't be read now: nothing is written or
        // deleted for it, and the next comparison looks again.
        return;
      }
      // Gone from the working copy since it was listed, without a deletion
      // by the person: left for the next comparison, which takes it back.
      if (!now) return;
    }
    let text: string | null = null;
    let fields: Fields | null = null;
    let support = found.support;
    if (working === 'present' && now) {
      const before =
        found.item && found.understood
          ? { item: found.item, understood: found.understood }
          : null;
      fields = itemToWrite(
        before,
        { kind: kind.kind, id, value: now.value, changed: now.changed },
        CHAINS[kind.kind],
      );
      if (fields) {
        text = textOf(fields, KINDS[kind.kind].locked);
        if (loaded.status === 'ok' && loaded.text === text) support = 'same';
      } else {
        support = 'newer';
      }
    }

    const action = decideItem(working, support);
    this.#newer.delete(name);
    this.#damaged.delete(name);
    switch (action) {
      case 'none':
        break;
      case 'leave':
        if (support === 'newer') this.#newer.add(name);
        else this.#damaged.add(name);
        break;
      case 'write': {
        if (text === null || fields === null) break;
        await this.#deps.writer.save(
          relative,
          text,
          sealing && {
            ...sealing,
            format: fields.format as number,
            needs: fields.needs as number,
          },
        );
        this.#savedAt = this.#clock.now();
        break;
      }
      case 'delete':
        await this.#deps.writer.remove(relative);
        this.#savedAt = this.#clock.now();
        break;
      case 'take-in': {
        if (!found.item || !found.understood) break;
        // Never without a snapshot of the working copy first.
        if (!(await mayTakeIn())) break;
        await kind.takeIn(id, found.understood, found.item.envelope.changed);
        break;
      }
      case 'drop':
        // Only for scripts, whose kind joins later.
        break;
    }
    // Done, or written since by a later Offlane, which this one never
    // deletes: either way the note is let go. A damaged file is left
    // noted, and deleted once it can be read.
    if (working === 'deleted' && (action !== 'leave' || support === 'newer')) {
      await this.#unnote(kind.kind, id);
    }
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
    await this.#saveNotes();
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
        if (count >= MAX_NOTED) break;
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
