// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps the search lists, the working copy and the Offlane folder in step,
// for every kind, by one mechanism that each kind joins. It stands in front
// of the folder's one owner (./saver.ts), which still writes everything in
// the folder; this part writes nothing there.
//
// One direction, with the working copy in the middle:
//
// - A change goes to the working copy (the kind's own work), then to its
//   search list at once, and to the folder a moment later. Search never
//   waits for the folder.
// - A deletion is noted on this Mac first, then taken out of the list, the
//   working copy and the folder, in that order. A stop at any point is
//   finished at the next start, from the note.
// - What is taken in from the folder goes to the working copy, and the
//   lists are swapped once, when the whole comparison is over: things
//   first, then aliases and pins made from them, then ranking. Search goes
//   on answering from the lists as they were meanwhile, and nobody sees a
//   kind's list half filled. The lists are never made from the folder.
//
// Each kind counts the changes made to its working copy, and this Mac's
// catalogue (./catalogue.ts) holds the count each had when it was last in
// step, so at start only the kinds whose counts differ (after a crash, say)
// are compared. Check Folder compares everything, puts right what it can,
// makes the lists again, and says what it found.
//
// Scripts join as well, but their list is made from `support/scripts`
// itself, as the folder is their only copy: each comparison reads it again,
// through the owner, which counts what it holds.
//
// No Electron import: everything is passed in, so tests run under Node.
import { differences } from '../../shared/folder/inStep';
import { isItemId, isKind, KINDS, type Kind } from '../../shared/folder/kinds';
import { ONE_FILES, type OneFile } from '../../shared/folder/oneFiles';
import type { FolderState } from '../../shared/folder/saving';
import type { FolderCatalogue } from './catalogue';
import { readNote, removeNote, writeNote } from './noteFile';
import {
  DeletionNotNoted,
  type FolderKind,
  type FolderOneFile,
  type FolderSaver,
  type ScriptsHeld,
  type WorkingItem,
} from './saver';

/** One kind's search list, held in memory by the kind. */
export interface SearchList {
  /**
   * Makes the list as the working copy has it now, to one side: every item
   * when `ids` is null, or only those (one the working copy hasn't is left
   * out). Gives what puts it in place, which must neither fail nor wait,
   * so several lists can be swapped at once.
   */
  prepare(ids: ReadonlySet<string> | null): Promise<() => void>;
  /** Takes one item out of the list, at once. */
  drop(id: string): void;
  /** The ids the list holds now. */
  ids(): ReadonlySet<string>;
  /** The ids the list is to hold now, where that isn't every item kept: a
   *  list made only while its part is open holds none while it is closed.
   *  Check Folder compares the list with these. */
  wanted?(): Promise<Iterable<string>>;
}

/** A kind as it joins: as it joins the folder's owner, with its list. */
export interface ListedKind extends FolderKind {
  search: SearchList;
  /**
   * The working copy's count of changes to this kind: raised in the same
   * write as each change and deletion made in Offlane, never by `takeIn`,
   * and kept with the working copy. A kind without it is compared with
   * the folder at every start.
   */
  changes?(): Promise<number>;
  /** Deletes one item from the working copy; nothing when it isn't there. */
  remove(id: string): Promise<void>;
}

/** What a part that is one file shows, made from it and from the things
 *  it points at: aliases and pins that point at things not here are kept
 *  in the file, and left out of what is shown (shared/folder/inStep.ts). */
export interface FileList {
  /** Makes what is shown, to one side; gives what puts it in place. */
  prepare(): Promise<() => void>;
}

/** A part that is one file as it joins, with what it shows, if anything. */
export interface ListedFile extends FolderOneFile {
  search?: FileList;
}

/** Scripts as they join: their list is made from the folder itself. */
export interface ListedScripts {
  /** Reads `support/scripts` again, making the list from it, and says
   *  what it holds; null where script commands don't use it. */
  read(): Promise<ScriptsHeld | null>;
  /** The ids the list holds now. */
  ids(): ReadonlySet<string>;
}

/** What Check Folder found. */
export interface CheckReport {
  /** How the folder stands after it. */
  state: FolderState;
  /** Things the working copy lacked, taken back from the folder. */
  takenIn: number;
  /** Things that were in the lists and not in the working copy, or the
   *  other way: each list is made again. */
  listsPutRight: number;
  /** Files that need a newer Offlane: left whole, and not listed. */
  newer: number;
  /** Files that couldn't be read or saved: left as they are. */
  damaged: number;
}

export interface FolderInStepDeps {
  /** The folder's one owner. */
  saver: FolderSaver;
  /** This Mac's catalogue, which the owner was given too. */
  catalogue: FolderCatalogue;
  /** The core's notes folder on this Mac, as the owner's. */
  notes: string;
  /** The most deletions kept noted at once; for tests. */
  maxNoted?: number;
  log?: (line: string) => void;
}

/** The note of deletions still to finish, in the notes folder. */
export const REMOVING_FILE = 'removing.json';
const MAX_NOTED = 100_000;
const MAX_NOTE_BYTES = 16 * 1024 * 1024;

export class FolderInStep {
  readonly #saver: FolderSaver;
  readonly #catalogue: FolderCatalogue;
  readonly #notes: string;
  readonly #maxNoted: number;
  readonly #log: (line: string) => void;
  readonly #kinds = new Map<Kind, ListedKind>();
  readonly #files = new Map<OneFile, ListedFile>();
  #scripts: ListedScripts | null = null;
  /** Deletions begun and not yet finished, by kind: noted on this Mac. */
  readonly #removing = new Map<Kind, Set<string>>();
  /** What was taken in and isn't in the lists yet. */
  readonly #pendingKinds = new Map<Kind, Set<string>>();
  readonly #pendingFiles = new Set<OneFile>();
  #swapWaiting = false;
  /** Kinds whose working copy couldn't be read while being compared. */
  readonly #unclean = new Set<Kind>();
  #takenIn = 0;
  #stopped = false;
  /** Work on the lists, one piece at a time, so a list is never made from
   *  a working copy older than one already put in place. */
  #lists: Promise<void> = Promise.resolve();
  /** Starts and checks, one at a time. */
  #work: Promise<unknown> = Promise.resolve();
  /** Writes of the note of deletions, one at a time. */
  #noteQueue: Promise<void> = Promise.resolve();
  /** The note an earlier run left, read once: before it is first written
   *  again, so a deletion made before the start can't write over it. */
  #noteRead: Promise<void> | null = null;

  constructor(deps: FolderInStepDeps) {
    this.#saver = deps.saver;
    this.#catalogue = deps.catalogue;
    this.#notes = deps.notes;
    this.#maxNoted = deps.maxNoted ?? MAX_NOTED;
    this.#log = (line) => {
      try {
        deps.log?.(line);
      } catch {
        // A log that fails is never the folder's problem.
      }
    };
  }

  /** A kind, or a part that is one file, joins: here, and through this, the
   *  folder's owner. The owner takes a folder in in the order its parts
   *  joined, so kinds join first, then the parts that are one file in
   *  their own order: aliases and pins before ranking. */
  join(part: ListedKind | ListedFile): void {
    const order = Object.keys(ONE_FILES) as OneFile[];
    if ('file' in part) {
      if (this.#files.has(part.file)) throw new Error('That part has joined.');
      const at = order.indexOf(part.file);
      if (at < 0) throw new Error('That isn’t a part.');
      if ([...this.#files.keys()].some((file) => order.indexOf(file) > at)) {
        throw new Error('That part joins before those after it.');
      }
      this.#saver.join(this.#fileForOwner(part));
      this.#files.set(part.file, part);
      return;
    }
    if (!isKind(part.kind)) throw new Error('That isn’t a kind.');
    if (this.#kinds.has(part.kind)) throw new Error('That kind has joined.');
    if (this.#files.size > 0) {
      throw new Error('Kinds join before the parts that point at them.');
    }
    this.#saver.join(this.#kindForOwner(part));
    this.#kinds.set(part.kind, part);
  }

  /** Scripts join: here, and through this, the folder's owner, which reads
   *  their folder at each comparison. */
  joinScripts(part: ListedScripts): void {
    if (this.#scripts) throw new Error('Scripts have joined.');
    this.#saver.joinScripts({ read: () => part.read() });
    this.#scripts = part;
  }

  /** Whether the list of `kind` holds `id`: what aliases, pins and ranking
   *  ask to know whether what they point at is here. */
  listed(kind: Kind, id: string): boolean {
    return this.#kinds.get(kind)?.search.ids().has(id) ?? false;
  }

  /**
   * Finishes deletions a stop left half-done, makes every list from the
   * working copy, then has the owner compare the folder: only the kinds
   * whose counts differ from the catalogue's. Never awaited on the way to
   * showing the launcher: the lists are made first, from this Mac alone.
   */
  start(): Promise<void> {
    return this.#serial(async () => {
      await this.#catalogue.load();
      await this.#readRemovingOnce();
      await this.#finishRemoving();
      await this.#build();
      await this.#compare(false);
    });
  }

  /** Check Folder: compares the working copy, the folder and the lists,
   *  puts right what it can, makes the lists again, and says what it
   *  found. */
  check(): Promise<CheckReport> {
    return this.#serial(async () => {
      this.#takenIn = 0;
      await this.#finishRemoving();
      // The scripts' list is made again from the folder as it is compared:
      // what it held before is what is put right.
      const scriptsBefore = new Set(this.#scripts?.ids() ?? []);
      await this.#compare(true);
      const scriptsPutRight = this.#scripts
        ? differences(scriptsBefore, this.#scripts.ids())
        : 0;
      const putRight = (await this.#build(true)) + scriptsPutRight;
      const status = this.#saver.status();
      return {
        state: status.state,
        takenIn: this.#takenIn,
        listsPutRight: putRight,
        newer: status.newer,
        damaged: status.damaged,
      };
    });
  }

  /** An item changed in the working copy: its list now, the folder in a
   *  moment. */
  async changed(kind: Kind, id: string): Promise<void> {
    const part = this.#kinds.get(kind);
    if (this.#stopped || !part || !isItemId(kind, id)) return;
    // Made again since it was deleted: the deletion is let go.
    if (this.#removing.get(kind)?.has(id)) {
      this.#unnote(kind, id).catch(() => {
        this.#log('The note of a deletion couldn’t be changed on this Mac.');
      });
    }
    this.#saver.changed(kind, id);
    await this.#inLists(async () => {
      const put = await part.search.prepare(new Set([id]));
      put();
    });
  }

  /** A part that is one file changed in the working copy. */
  async fileChanged(file: OneFile): Promise<void> {
    const part = this.#files.get(file);
    if (this.#stopped || !part) return;
    this.#saver.fileChanged(file);
    const search = part.search;
    if (!search) return;
    await this.#inLists(async () => {
      const put = await search.prepare();
      put();
    });
  }

  /**
   * The person deleted an item in Offlane. It is noted on this Mac, then
   * taken out of its list, the working copy and the folder, in that order.
   * Throws DeletionNotNoted when it couldn't be noted, and whatever the
   * working copy threw when it couldn't be deleted there; either way, the
   * rest is finished at the next start or Check Folder.
   */
  async deleted(kind: Kind, id: string): Promise<void> {
    const part = this.#kinds.get(kind);
    if (this.#stopped || !part || !isItemId(kind, id)) return;
    let noted = true;
    try {
      await this.#note(kind, id);
    } catch {
      noted = false;
    }
    await this.#inLists(() => part.search.drop(id));
    await part.remove(id);
    await this.#saver.deleted(kind, id);
    // The owner has it noted now: this note is no longer needed.
    await this.#unnote(kind, id).catch(() => {
      this.#log('The note of a deletion couldn’t be changed on this Mac.');
    });
    if (!noted) throw new DeletionNotNoted(NOT_NOTED);
  }

  /**
   * Notes deletions about to be made together in one change of the working
   * copy, before it is made, as `deleted` notes one: a stop between then
   * finishes them at the next start, and none is taken back in from the
   * folder meanwhile. Nothing is taken out here; each is finished with
   * `deleted` once the change is made, or let go with `notDeleted` if it
   * wasn't. Throws DeletionNotNoted when they couldn't be noted.
   */
  async deleting(kind: Kind, ids: readonly string[]): Promise<void> {
    if (this.#stopped || !this.#kinds.has(kind)) return;
    const checked = ids.filter((id) => isItemId(kind, id));
    if (checked.length === 0) return;
    try {
      await this.#noteAll(kind, checked, true);
    } catch {
      throw new DeletionNotNoted(NOT_NOTED);
    }
  }

  /** Lets go of deletions noted with `deleting` that weren't made after
   *  all, so the next start doesn't make them. */
  async notDeleted(kind: Kind, ids: readonly string[]): Promise<void> {
    await this.#unnoteAll(kind, ids);
  }

  /** Settles once the lists' work asked for so far is done. */
  async idle(): Promise<void> {
    await this.#work.catch(() => {});
    await this.#lists;
    await this.#noteQueue;
  }

  /** Stops as Offlane quits: the owner saves what it can in its time, and
   *  nothing here is written after. */
  async stop(budget?: number): Promise<void> {
    this.#stopped = true;
    await this.#saver.stop(budget);
  }

  // ---- Joining the owner

  /** The kind as the owner sees it: what it takes in waits for the swap,
   *  and a deletion under way is never taken back in. */
  #kindForOwner(part: ListedKind): FolderKind {
    return {
      kind: part.kind,
      list: () => part.list(),
      read: async (id): Promise<WorkingItem | null> => {
        try {
          return await part.read(id);
        } catch (error) {
          this.#unclean.add(part.kind);
          throw error;
        }
      },
      check: (id, value) => part.check(id, value),
      takeIn: async (id, value, changed) => {
        // Taken out of the working copy and not yet noted by the owner:
        // the folder's file is its last trace, and goes once it is.
        if (this.#removing.get(part.kind)?.has(id)) return;
        await part.takeIn(id, value, changed);
        this.#takenIn += 1;
        let ids = this.#pendingKinds.get(part.kind);
        if (!ids) this.#pendingKinds.set(part.kind, (ids = new Set()));
        ids.add(id);
        this.#swapLater();
      },
    };
  }

  #fileForOwner(part: ListedFile): FolderOneFile {
    return {
      file: part.file,
      read: () => part.read(),
      check: (value) => part.check(value),
      takeIn: async (value, changed, how) => {
        await part.takeIn(value, changed, how);
        this.#takenIn += 1;
        this.#pendingFiles.add(part.file);
        this.#swapLater();
      },
    };
  }

  // ---- The lists

  #inLists(work: () => void | Promise<void>): Promise<void> {
    const run = async () => {
      try {
        await work();
      } catch (error) {
        this.#log(`A search list couldn’t be made: ${nameOf(error)}.`);
      }
    };
    const next = this.#lists.then(run);
    this.#lists = next;
    return next;
  }

  /** Swaps in what was taken in once the owner has no more work, so a
   *  comparison under way is taken in whole. */
  #swapLater(): void {
    if (this.#swapWaiting) return;
    this.#swapWaiting = true;
    this.#saver
      .idle()
      .then(() => {
        this.#swapWaiting = false;
        return this.#swap();
      })
      .catch(() => {
        this.#swapWaiting = false;
      });
  }

  /** Puts what was taken in into the lists: every kind's at once, then
   *  the parts that point at things, in their own order. */
  #swap(): Promise<void> {
    return this.#inLists(async () => {
      if (this.#pendingKinds.size === 0 && this.#pendingFiles.size === 0) {
        return;
      }
      const kinds = new Map(this.#pendingKinds);
      const files = new Set(this.#pendingFiles);
      this.#pendingKinds.clear();
      this.#pendingFiles.clear();
      const puts: (() => void)[] = [];
      for (const [kind, ids] of kinds) {
        const part = this.#kinds.get(kind);
        if (!part) continue;
        try {
          puts.push(await part.search.prepare(ids));
        } catch (error) {
          this.#log(`The ${kind} list couldn’t be made: ${nameOf(error)}.`);
        }
      }
      for (const put of puts) put();
      // A thing taken in may be one an alias or pin points at, so every
      // part that shows something is made again, from the things' lists
      // as they are now.
      await this.#putFiles((file) => kinds.size > 0 || files.has(file));
    });
  }

  /** Makes what each part that is one file shows, in their order, and
   *  puts each in place: always after the things they point at. */
  async #putFiles(which: (file: OneFile) => boolean = () => true) {
    const puts: (() => void)[] = [];
    for (const file of this.#fileOrder()) {
      const search = this.#files.get(file)?.search;
      if (!search || !which(file)) continue;
      try {
        puts.push(await search.prepare());
      } catch (error) {
        this.#log(`The ${file} list couldn’t be made: ${nameOf(error)}.`);
      }
    }
    for (const put of puts) put();
  }

  /** The parts that are one file, in the order they are taken in: aliases
   *  and pins before ranking. */
  #fileOrder(): OneFile[] {
    return (Object.keys(ONE_FILES) as OneFile[]).filter((file) =>
      this.#files.has(file),
    );
  }

  /**
   * Makes every list from the working copy and swaps them in at once.
   * With `count`, first says how many ids each list and its working copy
   * didn't share, for Check Folder.
   */
  async #build(count = false): Promise<number> {
    let differ = 0;
    await this.#inLists(async () => {
      // What was taken in is in the working copy now: made with the rest.
      this.#pendingKinds.clear();
      this.#pendingFiles.clear();
      const puts: (() => void)[] = [];
      for (const [kind, part] of this.#kinds) {
        try {
          if (count) {
            const wanted = part.search.wanted
              ? await part.search.wanted()
              : await part.list();
            differ += differences(part.search.ids(), new Set(wanted));
          }
          puts.push(await part.search.prepare(null));
        } catch (error) {
          this.#log(`The ${kind} list couldn’t be made: ${nameOf(error)}.`);
        }
      }
      for (const put of puts) put();
      await this.#putFiles();
    });
    return differ;
  }

  // ---- Comparing, and the catalogue

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#work.then(work, work);
    this.#work = next.catch(() => {});
    return next;
  }

  /** Each kind's count of changes now; null for one that has none or
   *  whose count can't be read. */
  async #counts(): Promise<Map<Kind, number | null>> {
    const counts = new Map<Kind, number | null>();
    for (const [kind, part] of this.#kinds) {
      let count: number | null = null;
      try {
        const found = await part.changes?.();
        if (Number.isSafeInteger(found) && (found as number) >= 0) {
          count = found as number;
        }
      } catch {
        count = null;
      }
      counts.set(kind, count);
    }
    return counts;
  }

  /** Has the owner compare the folder, takes in what it took in, and
   *  notes in the catalogue each kind found in step. */
  async #compare(full: boolean): Promise<void> {
    if (this.#stopped) return;
    const before = await this.#counts();
    this.#unclean.clear();
    this.#catalogue.begin(before, full);
    try {
      await this.#saver.start();
      await this.#saver.idle();
    } finally {
      this.#catalogue.end();
    }
    await this.#swap();
    await this.#record(before);
  }

  /**
   * Notes in the catalogue the kinds now in step: those compared or passed
   * by just now, whose working copy could be read throughout, with no
   * deletion of theirs still to finish, and whose count didn't change on
   * the way, and that hold no file that is damaged or needs a newer
   * Offlane, as those must be looked at again at the next start. Nothing is
   * noted while the folder isn't in use.
   */
  async #record(before: ReadonlyMap<Kind, number | null>): Promise<void> {
    if (this.#stopped) return;
    const status = this.#saver.status();
    if (status.state !== 'ready' && status.state !== 'locked') return;
    // A kind holding a file that is damaged or needs a newer Offlane is
    // compared in full at every start, so that file is counted again; the
    // rest are noted.
    const notWhole = new Set<string>([...status.newerIn, ...status.damagedIn]);
    const seen = this.#catalogue.seen();
    // The owner lists both sides of every kind it may write before it
    // compares any, and a fault in that listing stops the whole comparison.
    // So a kind it may write and didn't list means the kinds it did list
    // were never compared, and none of them is in step yet.
    for (const kind of this.#kinds.keys()) {
      const writable = !KINDS[kind].locked || status.private === 'saved';
      if (writable && !seen.has(kind)) return;
    }
    const folders = new Set([...seen.values()].map((each) => each.folder));
    if (folders.size !== 1) return;
    const [folder] = folders as Set<string>;
    const inStep = new Map<Kind, { count: number; ids: readonly string[] }>();
    for (const [kind, part] of this.#kinds) {
      const count = before.get(kind) ?? null;
      if (
        count === null ||
        !seen.has(kind) ||
        this.#unclean.has(kind) ||
        notWhole.has(kind)
      ) {
        continue;
      }
      if ((this.#removing.get(kind)?.size ?? 0) > 0) continue;
      try {
        const ids = await part.list();
        if ((await part.changes?.()) !== count) continue;
        inStep.set(kind, { count, ids });
      } catch {
        continue;
      }
    }
    if (this.#stopped) return;
    try {
      await this.#catalogue.record(folder, inStep);
    } catch {
      this.#log(
        'This Mac’s catalogue of the Offlane folder couldn’t be saved.',
      );
    }
  }

  // ---- Deletions under way, noted on this Mac

  #notedCount(): number {
    let count = 0;
    for (const ids of this.#removing.values()) count += ids.size;
    return count;
  }

  #note(kind: Kind, id: string): Promise<void> {
    return this.#noteAll(kind, [id]);
  }

  /** Notes `ids` of `kind` with one write of the note; none of them where
   *  they wouldn't all fit. With `undo`, those it added are taken out again
   *  where the note couldn't be written. */
  async #noteAll(
    kind: Kind,
    ids: readonly string[],
    undo = false,
  ): Promise<void> {
    await this.#readRemovingOnce();
    const noted = this.#removing.get(kind);
    const fresh = [...new Set(ids)].filter((id) => !noted?.has(id));
    if (fresh.length === 0) return;
    if (this.#notedCount() + fresh.length > this.#maxNoted) {
      throw new Error('Too many deletions are waiting.');
    }
    let set = noted;
    if (!set) this.#removing.set(kind, (set = new Set()));
    for (const id of fresh) set.add(id);
    try {
      await this.#saveRemoving();
    } catch (error) {
      if (!undo) throw error;
      // Deletions noted ahead of a change that may not be made: one left
      // here would be finished at the next Check Folder, or written with
      // the next note, and delete what the person still has. The note is
      // written again without them, in case a write after this one kept
      // them.
      for (const id of fresh) set.delete(id);
      if (set.size === 0 && this.#removing.get(kind) === set) {
        this.#removing.delete(kind);
      }
      this.#saveRemoving().catch(() => {});
      throw error;
    }
  }

  #unnote(kind: Kind, id: string): Promise<void> {
    return this.#unnoteAll(kind, [id]);
  }

  async #unnoteAll(kind: Kind, ids: readonly string[]): Promise<void> {
    await this.#readRemovingOnce();
    const set = this.#removing.get(kind);
    if (!set) return;
    let gone = false;
    for (const id of ids) gone = set.delete(id) || gone;
    if (!gone) return;
    if (set.size === 0) this.#removing.delete(kind);
    await this.#saveRemoving();
  }

  /** Writes the note as it is now, after any write of it under way. */
  #saveRemoving(): Promise<void> {
    const write = async () => {
      if (this.#removing.size === 0) {
        await removeNote(this.#notes, REMOVING_FILE);
        return;
      }
      const items = Object.fromEntries(
        [...this.#removing].map(([kind, ids]) => [kind, [...ids]]),
      );
      await writeNote(
        this.#notes,
        REMOVING_FILE,
        JSON.stringify({ v: 1, items }),
      );
    };
    const next = this.#noteQueue.then(write);
    this.#noteQueue = next.catch(() => {});
    return next;
  }

  #readRemovingOnce(): Promise<void> {
    this.#noteRead ??= this.#readRemoving().catch(() => {
      this.#log('The note of deletions to finish couldn’t be read.');
    });
    return this.#noteRead;
  }

  /** Reads the note left by an earlier run, beside any made since. */
  async #readRemoving(): Promise<void> {
    const text = await readNote(this.#notes, REMOVING_FILE, MAX_NOTE_BYTES);
    if (text === null) return;
    let found: unknown;
    try {
      found = JSON.parse(text);
    } catch {
      this.#log('The note of deletions to finish isn’t whole.');
      return;
    }
    if (typeof found !== 'object' || found === null) return;
    const { v, items } = found as Record<string, unknown>;
    if (v !== 1 || typeof items !== 'object' || items === null) return;
    for (const [kind, ids] of Object.entries(items)) {
      if (!isKind(kind) || !Array.isArray(ids)) continue;
      for (const id of ids) {
        if (this.#notedCount() >= this.#maxNoted) return;
        if (!isItemId(kind, id)) continue;
        let set = this.#removing.get(kind);
        if (!set) this.#removing.set(kind, (set = new Set()));
        set.add(id);
      }
    }
  }

  /** Finishes each deletion noted: out of the list and the working copy,
   *  then handed to the owner. One that fails stays noted for next time;
   *  one of a kind that hasn't joined waits for it. */
  async #finishRemoving(): Promise<void> {
    // Copied first, as each deletion finished is taken out as it goes.
    for (const [kind, ids] of Array.from(this.#removing)) {
      const part = this.#kinds.get(kind);
      if (!part) continue;
      for (const id of Array.from(ids)) {
        if (this.#stopped) return;
        try {
          await this.#inLists(() => part.search.drop(id));
          await part.remove(id);
          await this.#saver.deleted(kind, id);
          await this.#unnote(kind, id);
        } catch (error) {
          this.#log(`A deletion couldn’t be finished: ${nameOf(error)}.`);
        }
      }
    }
  }
}

/** What the person is told where a deletion couldn't be noted. */
const NOT_NOTED =
  'A deletion couldn’t be noted on this Mac. It is saved to the Offlane folder in a moment.';

/** An error's name only: never its message, which may hold a path. */
const nameOf = (error: unknown) =>
  error instanceof Error ? error.name : 'unknown';
