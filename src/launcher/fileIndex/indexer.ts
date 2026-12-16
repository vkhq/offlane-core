// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps Offlane's own index of files up to date: the home folder, and any
// others the person added, listed by name and folder. It looks through them
// all the first time and once a week, and in between hears of each change
// from the folders' watch (FSEvents), so that only what changed is looked at
// again. On a Mac it notes the number of the last change it has written,
// and as it starts hears of all that changed since, rather than looking
// through everything (shared/launcher/fileEvents.ts). It waits while the
// disk has little space left, and goes on once there is more.
//
// It is the one writer of the index (./writer.ts): nothing else makes,
// writes or deletes it. It never reads it for a search either; the files
// view reads it on a connection of its own (./reader.ts), and learns how it
// is getting on only from what this reports. It runs in the index's own
// process (./serve.ts), never in the core, and is told what to do only
// through `start`, `lookAgain`, `foldersChanged`, `erase` and `stop`.
//
// A look through everything notes where it is as it goes, and as it stops,
// so that a core stopped part way (an update, a quit) carries on from there
// rather than starting over. An index an older Offlane kept is copied into
// the current layout first, while it still answers searches.
//
// The media apps' libraries (Music › Music, Music › iTunes, Movies › TV) are
// looked into only when the core says Offlane has Full Disk Access; it is
// never probed for here, as reading inside them without it is what makes
// macOS ask. A change of access is seen at the next start, or Look Again,
// and the next look follows it: inside them once given, and without what
// was listed in them once lost.
//
// The Offlane folder, once one is chosen, has rules of its own
// (shared/folder/fileSearch.ts): its `data` is always looked in, and of its
// `support` only the folders people write in are listed. What Offlane
// writes there all day is dropped as it is heard of, before anything is
// read. When the folder is chosen, moved or no longer used, only the old
// place and the new one are looked through again, never the home folder;
// that is noted once it is written, so a stop part way, or a change made
// while the index was off, is put right at the next start.
//
// It only ever reads the disk: no file is changed, moved or deleted from
// here but the index's own. Everything that touches the Mac is passed in,
// so unit tests run it with fakes. No Electron import.
import { existsSync } from 'node:fs';
import { lstat, statfs } from 'node:fs/promises';
import path from 'node:path';

import {
  type EventsMark,
  LOOK_EVERY_MS,
  markHolds,
  MAX_FOLDER_LOOKS,
  meaningOf,
  planStart,
  readEventsMark,
  untilWeeklyLook,
} from '../../../shared/launcher/fileEvents';
import {
  leftOutOfSearch,
  placesToLookAgain,
  type SearchedFolder,
  searchedFolder,
  searchRoots,
} from '../../../shared/folder/fileSearch';
import {
  BATCHES_PER_SAVE,
  belongsInIndex,
  changesToLook,
  type FileIndexProgress,
  type FileIndexState,
  leftOutOfHome,
  type LookState,
  lookPlan,
  MAX_CHANGES,
  MAX_PENDING,
  planFolder,
  readLookState,
  REPORT_EVERY_MS,
  rootOf,
  waitsForDisk,
} from '../../../shared/launcher/fileIndex';
import { IGNORE_FILE, type KeepsFile } from '../providers/ignore';
import type { Clock } from '../scheduler';

import { convertOlder } from './convert';
import { crawl, type ReadFolder } from './crawl';
import { eraseIndex } from './erase';
import { INDEX_FILE, indexBytes, META, OLDER_FILE, partsOf } from './layout';
import {
  type FileEvent,
  type FileEvents,
  type WatchTree,
  watchTree,
} from './watch';
import {
  eraseOlder,
  type IndexEntry,
  type IndexWriter,
  openIndexWriter,
} from './writer';

/** How long after hearing of a change it looks: changes come in bursts,
 *  and a file being written is looked at once it is whole. */
export const SETTLE_MS = 1_500;
/** How often it looks through everything, for changes not heard of. */
export { LOOK_EVERY_MS };
/** How long after the watch stops hearing anything it looks through
 *  everything, and watches afresh. */
export const LOST_LOOK_MS = 24 * 3_600_000;
/** How often the free space is read again while it waits for more. */
export const DISK_EVERY_MS = 10 * 60_000;

export interface FileIndexerDeps {
  /** The launcher's folder, where the database is kept. */
  dir: string;
  home: string;
  /** The folders the person added, besides their home folder. */
  folders: () => readonly string[];
  /** The Offlane folder, when one is chosen. */
  offlane?: () => string | null;
  /** Which paths the ignore file lets be listed, as it is now. */
  keeps: () => Promise<KeepsFile>;
  /** A path as it is on disk now; null for one that is gone. */
  stat?: (filePath: string) => Promise<IndexEntry | null>;
  read?: ReadFolder;
  /** Node's watch, used where `events` isn't given. */
  watch?: WatchTree;
  /** macOS's numbered changes (FSEvents), where the native part is there:
   *  then the index carries on from the last change written as it starts,
   *  rather than looking through everything. */
  events?: FileEvents;
  /** Keeps one of the index's files out of Time Machine: it is made again
   *  from the disk. */
  keepOutOfBackup?: (file: string) => void;
  /** The free space, in bytes, on the disk the database is on; null when
   *  it can't be read. */
  freeSpace?: (dir: string) => Promise<number | null>;
  clock?: Clock;
  /** Waits a moment between folders while it looks. */
  breathe?: () => Promise<void>;
  /** Told how it is getting on: at once when its state changes, and
   *  otherwise at most every REPORT_EVERY_MS. */
  report?: (progress: FileIndexProgress) => void;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

const statOnDisk = async (filePath: string): Promise<IndexEntry | null> => {
  const info = await lstat(filePath).catch(() => null);
  return info
    ? {
        path: filePath,
        folder: info.isDirectory(),
        mtime: Math.round(info.mtimeMs),
      }
    : null;
};

const freeOnDisk = async (dir: string): Promise<number | null> => {
  const info = await statfs(dir).catch(() => null);
  return info ? info.bavail * info.bsize : null;
};

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

export class FileIndexer {
  private readonly clock: Clock;
  private db: IndexWriter | null = null;
  /** Whether it should be running: it may be turned off while it starts. */
  private wanted = false;
  private starting: Promise<boolean> | null = null;
  private failed: string | null = null;
  /** Waiting for disk space: nothing is written meanwhile. */
  private waiting = false;
  /** Copying an older Offlane's index into the current layout. */
  private converting = false;
  /** Whether there is an older Offlane's index to copy first. */
  private older = false;
  /** Whether no look through everything has ended yet. */
  private firstLook = false;
  /** The look through everything under way, if one is, and whether
   *  another was asked for meanwhile. */
  private looking: Promise<void> | null = null;
  private lookAgainAfter = false;
  /** Where the look under way could carry on from, as of the last batch
   *  written. */
  private lastSafe: LookState | null = null;
  /** Paths heard of that are still to be looked at, or that so many
   *  changed that everything is to be. */
  private heard = new Set<string>();
  private everything = false;
  private applying: Promise<void> | null = null;
  /** Each look's number: what a look through everything didn't see, it
   *  forgets. */
  private generation = 0;
  private roots: string[] = [];
  /** The Offlane folder whose rules the index follows now, and how many
   *  times it has changed while the index was open. */
  private folder: SearchedFolder | null = null;
  private folderMoves = 0;
  /** Whether a change of the Offlane folder is still to be written: its
   *  places looked through again, and that noted. */
  private folderDue = false;
  /** The folders watched, as last watched. */
  private watched = '';
  private unreadable = 0;
  private bytes = 0;
  /** Whether Offlane has Full Disk Access, as the core last said. */
  private fullDisk = false;
  /** What stops each thing started. */
  private unwatch: (() => void)[] = [];
  /** Folders to look through again, all inside them: macOS said too much
   *  changed there to tell. */
  private rescan = new Set<string>();
  /** Where it has got to in macOS's changes, as saved, and the number of
   *  the latest change heard of since. */
  private mark: EventsMark | null = null;
  private heardUpTo = 0;
  private settle: (() => void) | null = null;
  /** The next look through everything waited for, and when it is due. */
  private lookTimer: (() => void) | null = null;
  private lookDue = 0;
  private diskCheck: (() => void) | null = null;
  /** What was last reported, when, and the report waiting to go. */
  private reported: { state: FileIndexState; at: number } | null = null;
  private reportLater: (() => void) | null = null;

  constructor(private readonly deps: FileIndexerDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** Whether a path is the index's own folder, or in it, the home
   *  folder's Library, or a part of the Offlane folder's `support` that
   *  isn't listed. The index's own folder is never listed: each write to
   *  the database would be heard of as a change, and looking at it would
   *  write again, for ever. */
  private leftOut(filePath: string): boolean {
    const own = this.deps.dir;
    return (
      filePath === own ||
      filePath.startsWith(`${own}/`) ||
      leftOutOfHome(filePath, this.deps.home, this.roots) ||
      leftOutOfSearch(filePath, this.folder)
    );
  }

  /** The Offlane folder as it is now, read from whoever keeps it. */
  private folderNow(): SearchedFolder | null {
    try {
      return searchedFolder(this.deps.offlane?.() ?? null);
    } catch {
      return null;
    }
  }

  /** The folders looked in, for the Offlane folder followed now. */
  private rootsNow(): string[] {
    return searchRoots(this.deps.home, this.deps.folders(), this.folder);
  }

  /** The ignore file's say, with what is never listed left out too. */
  private async keeping(): Promise<KeepsFile> {
    const keeps = await this.deps.keeps();
    return (file) => !this.leftOut(file.path) && keeps(file);
  }

  /** Whether it is on and keeping the index. */
  isOn(): boolean {
    return this.db !== null;
  }

  /**
   * Turns it on: opens the database (making it if there is none), copies
   * an older Offlane's index into it if there is one, looks through every
   * folder, carrying on from where a look stopped, and starts watching
   * them. False if the database couldn't be opened. Settles once it is
   * open: the rest goes on after. `fullDisk` is whether Offlane has Full
   * Disk Access, as the core found it.
   */
  start(fullDisk = false): Promise<boolean> {
    this.wanted = true;
    this.access(fullDisk);
    if (this.db) return Promise.resolve(true);
    if (this.starting) return this.starting;
    this.starting = this.startNow().finally(() => {
      this.starting = null;
      this.report(true);
    });
    this.report(true);
    return this.starting;
  }

  private async startNow(): Promise<boolean> {
    const { dir } = this.deps;
    let db: IndexWriter;
    this.older = existsSync(path.join(dir, OLDER_FILE));
    try {
      db = await openIndexWriter(dir, this.older);
    } catch (error) {
      console.error('[launcher] The file index couldn’t be opened:', error);
      this.failed = 'The file index couldn’t be opened.';
      return false;
    }
    // Turned off while it opened.
    if (!this.wanted) {
      db.close();
      return false;
    }
    this.failed = null;
    this.db = db;
    // Read once the database is open, so a change while it opened is seen.
    this.folder = this.folderNow();
    this.folderDue = false;
    this.converting = this.older && db.meta(META.complete) !== '1';
    // Copying an older index is no first look: it lists all at the end.
    this.firstLook = !this.converting && db.meta(META.looked) === null;
    this.unreadable = Number(db.meta(META.unreadable) ?? 0) || 0;
    this.generation = this.clock.now();
    this.roots = this.rootsNow();
    db.setRoots(this.roots);
    // A folder taken off the list while it was off. Not while an older
    // index is still to be copied: what it lists is kept to the end.
    if (!this.converting) db.keepOnly(this.roots);
    this.keepOutOfBackup();
    void this.measure();
    // Access given or lost since the last look: only a look follows it.
    if (
      !this.converting &&
      this.listedWith(db) === this.fullDisk &&
      this.carryOn(db)
    ) {
      // The Offlane folder changed while it was off, or before what that
      // changed was written: only its places are looked through again.
      const listed = db.meta(META.offlane) ?? '';
      if (listed !== (this.folder?.folder ?? '')) {
        this.folderChanged(db, searchedFolder(listed));
      }
      return true;
    }
    void this.lookEverything();
    return true;
  }

  /** Whether what is listed was looked for with Full Disk Access, inside
   *  the media apps' libraries. An older Offlane always looked there. */
  private listedWith(db: IndexWriter): boolean {
    return db.meta(META.fullDisk) !== '0';
  }

  /** The core says whether Offlane has Full Disk Access. If that changed
   *  while the index is open, everything is looked through again, so the
   *  media apps' libraries are listed, or forgotten, as it now allows. */
  private access(fullDisk: boolean): void {
    const changed = this.fullDisk !== fullDisk;
    this.fullDisk = fullDisk;
    if (changed && this.db && !this.starting) void this.lookEverything();
  }

  /** Whether it can start by hearing what changed since it last stopped,
   *  rather than by looking: then it starts listening from there. */
  private carryOn(db: IndexWriter): boolean {
    const events = this.deps.events;
    if (!events) return false;
    this.mark = readEventsMark(db.meta(META.events));
    const looked = this.lookedAt(db);
    const now = this.clock.now();
    const plan = planStart({
      mark: this.mark,
      volumes: this.volumesNow(),
      latest: events.latestId(),
      looked,
      lookSaved: db.meta(META.look) !== null,
      now,
    });
    if (plan.look !== 'none') return false;
    this.watchAll(plan.since);
    this.lookLater(untilWeeklyLook(looked, now));
    return true;
  }

  /** When the last look through everything ended; null if none has. */
  private lookedAt(db: IndexWriter): number | null {
    const text = db.meta(META.looked);
    const at = text === null ? NaN : Number(text);
    return Number.isFinite(at) ? at : null;
  }

  /** The volume each folder looked in is on now. */
  private volumesNow(): Record<string, string | null> {
    const events = this.deps.events;
    const volumes: Record<string, string | null> = {};
    for (const root of this.roots) volumes[root] = events?.volume(root) ?? null;
    return volumes;
  }

  /** Saves where it has got to in macOS's changes, or forgets it with
   *  null, so that the next start looks through everything. */
  private saveMark(db: IndexWriter, mark: EventsMark | null): void {
    this.mark = mark;
    try {
      db.setMeta(META.events, mark === null ? null : JSON.stringify(mark));
    } catch (error) {
      this.mark = null;
      console.warn(
        '[launcher] Where the file index is couldn’t be saved:',
        error,
      );
    }
  }

  /** Keeps the database's files out of Time Machine. */
  private keepOutOfBackup(): void {
    const keep = this.deps.keepOutOfBackup;
    if (!keep) return;
    for (const name of partsOf(INDEX_FILE)) {
      const file = path.join(this.deps.dir, name);
      if (!existsSync(file)) continue;
      try {
        keep(file);
      } catch (error) {
        console.warn('[launcher] The file index is in Time Machine:', error);
      }
    }
  }

  /** Turns it off, noting where a look under way is, so that the next
   *  start carries on from there. What was listed is kept. */
  async stop(): Promise<void> {
    this.wanted = false;
    await this.starting?.catch(() => false);
    this.saveLook();
    this.halt();
    await this.looking?.catch(() => {});
    await this.applying?.catch(() => {});
    this.report(true);
  }

  private halt(): void {
    for (const off of this.unwatch) off();
    this.unwatch = [];
    this.settle?.();
    this.settle = null;
    this.lookTimer?.();
    this.lookTimer = null;
    this.diskCheck?.();
    this.diskCheck = null;
    this.reportLater?.();
    this.reportLater = null;
    this.heard.clear();
    this.rescan.clear();
    this.everything = false;
    this.mark = null;
    this.heardUpTo = 0;
    this.waiting = false;
    this.converting = false;
    this.lastSafe = null;
    this.db?.close();
    this.db = null;
  }

  /**
   * Turns it off and deletes the database, of every layout, every part of
   * it, so that nothing of what it listed is left. The files themselves
   * are never touched.
   */
  async erase(): Promise<void> {
    this.wanted = false;
    await this.starting?.catch(() => false);
    // Nothing is saved: it is all to go.
    this.halt();
    await this.looking?.catch(() => {});
    await this.applying?.catch(() => {});
    await eraseIndex(this.deps.dir);
    this.bytes = 0;
    this.unreadable = 0;
    this.failed = null;
    this.firstLook = false;
    this.report(true);
  }

  /** The folders to look in have changed: those taken off are forgotten,
   *  and those added are looked through. */
  foldersChanged(): void {
    const db = this.db;
    if (!db) return;
    this.roots = this.rootsNow();
    db.setRoots(this.roots);
    if (!this.converting) db.keepOnly(this.roots);
    void this.measure();
    void this.lookEverything();
  }

  /** The Offlane folder was chosen, moved or is no longer used: what is
   *  listed of the old place and the new one is made to follow it, and
   *  nothing else is looked through. While it is off, the next start sees
   *  to it. */
  offlaneChanged(): void {
    const db = this.db;
    if (!db) return;
    const before = this.folder;
    const after = this.folderNow();
    if ((before?.folder ?? null) === (after?.folder ?? null)) return;
    this.folder = after;
    this.folderChanged(db, before);
  }

  /** Follows the Offlane folder now followed, after `before`: the folders
   *  looked in again, what is outside them forgotten, and the places whose
   *  rules changed looked through again, once what is under way is done. */
  private folderChanged(db: IndexWriter, before: SearchedFolder | null): void {
    this.folderMoves += 1;
    this.folderDue = true;
    this.roots = this.rootsNow();
    db.setRoots(this.roots);
    if (!this.converting) db.keepOnly(this.roots);
    void this.measure();
    // Waiting for disk space, nothing is watched or written: the look
    // when there is space again sees to it all.
    if (this.waiting) return;
    if (this.watchKey() !== this.watched) this.watchAll(this.watchSince());
    const places = placesToLookAgain(before, this.folder, this.roots);
    if (places.length === 0) {
      this.folderWritten(db, this.folderMoves);
      return;
    }
    for (const place of places) this.rescan.add(place);
    this.later();
  }

  /** Notes that what is listed follows the Offlane folder now followed,
   *  if it hasn't changed again since `moves`. With macOS's numbered
   *  changes, a folder looked in that is new to the mark is added to it,
   *  now that it is looked through, so the next start can carry on. */
  private folderWritten(db: IndexWriter, moves: number): void {
    if (!this.folderDue || moves !== this.folderMoves || this.db !== db) {
      return;
    }
    this.folderDue = false;
    try {
      db.setMeta(META.offlane, this.folder?.folder ?? '');
    } catch (error) {
      console.warn(
        '[launcher] The file index’s folder couldn’t be noted:',
        error,
      );
      return;
    }
    const mark = this.mark;
    if (!this.deps.events || !mark) return;
    const volumes = { ...mark.volumes };
    let added = false;
    for (const [root, volume] of Object.entries(this.volumesNow())) {
      if (volume === null || Object.hasOwn(volumes, root)) continue;
      volumes[root] = volume;
      added = true;
    }
    if (added) this.saveMark(db, { id: mark.id, volumes });
  }

  /** Looks through everything again, as the person asked, with Full Disk
   *  Access as the core found it just now. */
  lookAgain(fullDisk = this.fullDisk): void {
    this.fullDisk = fullDisk;
    if (this.db) void this.lookEverything();
  }

  /** Whether the disk has too little space for it to go on. */
  private async checkDisk(): Promise<boolean> {
    const free = await (this.deps.freeSpace ?? freeOnDisk)(this.deps.dir).catch(
      () => null,
    );
    this.waiting = waitsForDisk(free, this.waiting);
    if (this.waiting && !this.diskCheck) this.waitForDisk();
    return this.waiting;
  }

  /** Waiting for space: nothing is watched or written, and the free space
   *  is read again now and then. Once there is enough, the look carries
   *  on, as changes weren't heard meanwhile. */
  private waitForDisk(): void {
    for (const off of this.unwatch) off();
    this.unwatch = [];
    this.heard.clear();
    this.rescan.clear();
    this.everything = false;
    this.diskCheck?.();
    const db = this.db;
    this.report(true);
    // A look reads the free space first, and waits again if there still
    // isn't enough.
    this.diskCheck = this.clock.wait(DISK_EVERY_MS, () => {
      this.diskCheck = null;
      if (this.db === db && db) void this.lookEverything();
    });
  }

  /** Settles once nothing is under way: no start, no look and no change
   *  being looked at. */
  async idle(): Promise<void> {
    for (;;) {
      const busy = this.starting ?? this.looking ?? this.applying;
      if (!busy) return;
      await busy.catch(() => {});
    }
  }

  /** Looks through every folder, and forgets what is no longer there. One
   *  look at a time: asked for during one, another follows it. */
  lookEverything(): Promise<void> {
    if (this.looking) {
      this.lookAgainAfter = true;
      return this.looking;
    }
    this.looking = this.lookNow()
      .catch((error) => {
        console.error('[launcher] Looking for files failed:', error);
      })
      .finally(() => {
        this.looking = null;
        this.report(true);
        if (this.lookAgainAfter && this.db) {
          this.lookAgainAfter = false;
          void this.lookEverything();
          return;
        }
        this.lookAgainAfter = false;
        // What was heard of while it looked.
        if (this.db && this.heardSome()) this.later();
      });
    this.report(true);
    return this.looking;
  }

  /** Notes where the look under way is, as of the last batch written. One
   *  with too many folders still to read is started again instead, and so
   *  is not carried on from macOS's changes either. */
  private saveLook(): void {
    const db = this.db;
    const safe = this.lastSafe;
    if (!db || !safe) return;
    try {
      const whole = safe.pending.length <= MAX_PENDING;
      db.setMeta(META.look, whole ? JSON.stringify(safe) : null);
      if (!whole && this.deps.events) this.saveMark(db, null);
    } catch (error) {
      console.warn(
        '[launcher] Where the file index is couldn’t be saved:',
        error,
      );
    }
  }

  /** Copies an older Offlane's index into the current one, if there is
   *  one still to copy. False if told to stop first. */
  private async convert(db: IndexWriter): Promise<boolean> {
    if (!this.converting) return true;
    this.report(true);
    const ended = await convertOlder(this.deps.dir, {
      writer: db,
      stopped: () => this.db !== db,
      breathe: this.deps.breathe ?? nextTurn,
      copied: () => this.report(false),
    });
    if (ended === 'stopped') return false;
    this.converting = false;
    if (ended === 'done') {
      // The current file answers now, and holds all the older one did,
      // which was looked through already: no "so far" is shown.
      await eraseOlder(this.deps.dir);
      this.older = false;
      if (db.meta(META.looked) === null) {
        db.setMeta(META.looked, String(this.clock.now()));
      }
      this.firstLook = false;
    } else {
      // An older file of no use: the current one answers, and the older
      // one goes once a look through everything has filled it.
      db.setMeta(META.complete, '1');
      this.firstLook = db.meta(META.looked) === null;
    }
    db.keepOnly(this.roots);
    this.report(true);
    return true;
  }

  private async lookNow(): Promise<void> {
    const db = this.db;
    if (!db) return;
    if (await this.checkDisk()) return;
    if (this.db !== db) return;
    if (!(await this.convert(db))) return;
    if (this.db !== db) return;
    let saved = readLookState(db.meta(META.look));
    // A look through everything follows the Offlane folder as it is now.
    const moves = this.folderMoves;
    // Fixed for the whole look, so that what it lists follows one access.
    const fullDisk = this.fullDisk;
    // A look begun with other access is started afresh: carried on, what
    // it listed inside the media libraries would be kept, or never read.
    if (saved && this.listedWith(db) !== fullDisk) saved = null;
    const events = this.deps.events;
    /** The change to hear from: one a look carried on began at. */
    let since: number | null = null;
    if (events) {
      const mark = readEventsMark(db.meta(META.events));
      if (
        saved &&
        mark &&
        markHolds(mark, this.volumesNow(), events.latestId())
      ) {
        this.mark = mark;
        since = mark.id;
      } else {
        // On another volume, or another Mac: it starts afresh.
        saved = null;
      }
    }
    const generation =
      saved?.generation ?? Math.max(this.generation + 1, this.clock.now());
    this.generation = generation;
    const keeps = await this.keeping();
    if (this.db !== db) return;
    let unreadable = saved?.unreadable ?? 0;
    const done = saved
      ? saved.done.filter((one) => this.roots.includes(one))
      : [];
    if (events && !saved) {
      // A look afresh hears of what changes from its start. That is saved
      // only once the look itself is, so a look stopped before it is saved
      // starts again, and one stopped after carries on from there.
      this.lastSafe = {
        generation,
        done: [],
        current: null,
        pending: [],
        unreadable: 0,
      };
      this.saveLook();
      since = events.latestId();
      const volumes: Record<string, string> = {};
      for (const [root, volume] of Object.entries(this.volumesNow())) {
        if (volume !== null) volumes[root] = volume;
      }
      this.saveMark(db, since === null ? null : { id: since, volumes });
    }
    // Noted only now, in the same turn as the look itself was saved: a core
    // stopped before then finds the access it last listed with, and so
    // looks again rather than carrying on from macOS's changes.
    db.setMeta(META.fullDisk, fullDisk ? '1' : '0');
    // A folder taken off the list while it was off, or while it looked.
    db.keepOnly(this.roots);
    this.watchAll(since);
    // The list is replaced, never changed in place, as folders are added
    // or taken off: this goes through it as it was when the look began.
    for (const { root, start } of lookPlan(this.roots, saved)) {
      // Turned off, waiting for space, or the folder taken off the list.
      const stopped = () =>
        this.db !== db || this.waiting || !this.roots.includes(root);
      this.lastSafe = {
        generation,
        done: [...done],
        current: root,
        pending: [...start],
        unreadable,
      };
      let batches = 0;
      const ended = await crawl(start, {
        read: this.deps.read,
        keeps,
        fullDisk,
        breathe: this.deps.breathe,
        put: async (entries, resumeFrom) => {
          if (stopped()) return;
          db.put(entries, generation);
          // Written: a look stopped from here on carries on after it.
          this.lastSafe = {
            generation,
            done: [...done],
            current: root,
            pending: resumeFrom(),
            unreadable,
          };
          batches += 1;
          if (batches % BATCHES_PER_SAVE === 0) {
            this.saveLook();
            await this.checkDisk();
          }
          this.report(false);
        },
        unreadable: (folder) => {
          unreadable += 1;
          if (!stopped()) db.keepTree(folder, generation);
        },
        stopped,
      });
      if (this.db !== db) return;
      if (this.waiting) {
        this.saveLook();
        return;
      }
      // The folder was taken off the list: what was listed of it goes.
      if (!this.roots.includes(root)) {
        db.keepOnly(this.roots);
        continue;
      }
      // What wasn't seen is gone, or is left out now.
      if (ended === 'done') {
        db.sweep(
          root,
          generation,
          this.roots.filter(
            (one) => one !== root && rootOf(one, [root]) === root,
          ),
        );
        done.push(root);
        this.lastSafe = {
          generation,
          done: [...done],
          current: null,
          pending: [],
          unreadable,
        };
        this.saveLook();
      }
    }
    if (this.db !== db) return;
    // A whole look: the next starts afresh.
    this.lastSafe = null;
    db.setMeta(META.look, null);
    db.setMeta(META.unreadable, String(unreadable));
    db.setMeta(META.looked, String(this.clock.now()));
    this.folderDue = true;
    this.folderWritten(db, moves);
    this.unreadable = unreadable;
    this.firstLook = false;
    // The current file is whole now: an older Offlane's goes.
    if (this.older) {
      await eraseOlder(this.deps.dir);
      this.older = false;
    }
    this.keepOutOfBackup();
    await this.measure();
    this.lookLater(LOOK_EVERY_MS);
  }

  /** What is watched besides the folders looked in: the Offlane folder's
   *  `support`, where none of them holds it, so that a change to its
   *  ignore file is heard of. Nothing else in it is listed from there. */
  private watchedApart(): string[] {
    const support = this.folder?.support;
    return support && rootOf(support, this.roots) === null ? [support] : [];
  }

  /** The folders watched, as one text to tell a change by. */
  private watchKey(): string {
    return JSON.stringify([this.roots, this.watchedApart()]);
  }

  /** Where watching afresh hears from, so that nothing between the last
   *  change heard and now is missed. */
  private watchSince(): number | null {
    if (!this.deps.events) return null;
    if (this.heardUpTo > 0) return this.heardUpTo;
    return this.mark?.id ?? this.deps.events.latestId();
  }

  /** Watches each folder looked in, afresh: with macOS's numbered
   *  changes, from `since` (null: from now). */
  private watchAll(since: number | null): void {
    for (const off of this.unwatch) off();
    this.unwatch = [];
    this.watched = this.watchKey();
    const db = this.db;
    const events = this.deps.events;
    const apart = this.watchedApart();
    if (events) {
      this.heardUpTo = since ?? 0;
      this.unwatch.push(
        events.watch(
          [...this.roots, ...apart],
          since,
          (list) => {
            if (this.db === db) this.heardEvents(list);
          },
          // Nothing will be heard: a look later watches again.
          () => {
            if (this.db === db) this.lookLater(LOST_LOOK_MS);
          },
        ),
      );
      return;
    }
    const watch = this.deps.watch ?? watchTree;
    for (const root of [...this.roots, ...apart]) {
      this.unwatch.push(
        watch(
          root,
          (filePath) => this.heardOf(filePath),
          // Nothing more is heard from this folder: the next look through
          // everything watches it again.
          () => {
            if (this.db === db) this.lookLater(LOST_LOOK_MS);
          },
        ),
      );
    }
  }

  /** What macOS told of: each path changed, each folder to look through
   *  again, or everything. */
  private heardEvents(events: readonly FileEvent[]): void {
    if (!this.db || this.waiting) return;
    for (const event of events) {
      if (event.id > this.heardUpTo) this.heardUpTo = event.id;
      const meaning = meaningOf(event.flags);
      if (meaning === 'path') this.heardOf(event.path);
      else if (meaning === 'folder') this.heardFolder(event.path);
      else if (meaning === 'everything') this.heardOf(null);
    }
  }

  /** Too much changed in a folder to say what: it is looked through
   *  again, or each folder looked in that it holds. */
  private heardFolder(folder: string): void {
    if (!this.db || this.waiting) return;
    const held = this.roots.filter((root) => rootOf(root, [folder]) === folder);
    if (held.length > 0) {
      for (const root of held) this.rescan.add(root);
    } else {
      const root = rootOf(folder, this.roots);
      if (!root || !belongsInIndex(folder, root, this.fullDisk)) return;
      if (this.leftOut(folder)) return;
      this.rescan.add(folder);
    }
    if (this.rescan.size > MAX_FOLDER_LOOKS) this.everything = true;
    this.later();
  }

  /** Whether anything heard of is still to be looked at. */
  private heardSome(): boolean {
    return this.heard.size > 0 || this.rescan.size > 0 || this.everything;
  }

  /** A path changed (null: something did, it isn't known what). Only what
   *  belongs in the index is looked at again. */
  private heardOf(filePath: string | null): void {
    if (!this.db || this.waiting) return;
    if (filePath === null) this.everything = true;
    // The Offlane folder's ignore file changed: what it leaves out may
    // have too, everywhere.
    else if (filePath === this.folder?.ignore) this.everything = true;
    else {
      const root = rootOf(filePath, this.roots);
      if (!root || !belongsInIndex(filePath, root, this.fullDisk)) return;
      if (this.leftOut(filePath)) return;
      this.heard.add(filePath);
      if (this.heard.size > MAX_CHANGES) this.everything = true;
    }
    this.later();
  }

  /** Looks at what changed soon, however many changes follow. */
  private later(): void {
    this.settle?.();
    this.settle = this.clock.wait(SETTLE_MS, () => {
      this.settle = null;
      void this.applyHeard();
    });
  }

  /** Looks at what was heard of. Waits for a look through everything that
   *  is under way: it may see the same. */
  applyHeard(): Promise<void> {
    // Whichever is under way looks at what is left once it is done.
    if (this.looking) return this.looking;
    if (this.applying) return this.applying;
    const paths = this.heard;
    const folders = this.rescan;
    const everything = this.everything;
    /** The latest change these cover: once they are written, the next
     *  start carries on after it. */
    const upTo = this.heardUpTo;
    /** The change of the Offlane folder these cover, if any. */
    const moves = this.folderMoves;
    this.heard = new Set();
    this.rescan = new Set();
    this.everything = false;
    if (everything) return this.lookEverything();
    const changes = changesToLook(paths);
    if ('everything' in changes) return this.lookEverything();
    const db = this.db;
    this.applying = this.apply(changes.paths, [...folders])
      .then((written) => {
        if (!written || !db || this.db !== db) return;
        this.heardTo(db, upTo);
        this.folderWritten(db, moves);
      })
      .catch((error) => {
        console.error('[launcher] Changed files couldn’t be listed:', error);
      })
      .finally(() => {
        this.applying = null;
        this.report(false);
        // What was heard of while it looked.
        if (this.db && this.heardSome()) this.later();
      });
    return this.applying;
  }

  /** Saves that every change up to `id` is written, never before it is. */
  private heardTo(db: IndexWriter, id: number): void {
    const mark = this.mark;
    if (!this.deps.events || !mark || id <= mark.id) return;
    this.saveMark(db, { id, volumes: mark.volumes });
  }

  /** Looks at each path changed, and through each folder to look through
   *  again. Whether all of it was written: false if it was stopped. */
  private async apply(
    paths: readonly string[],
    folders: readonly string[] = [],
  ): Promise<boolean> {
    const db = this.db;
    if (!db) return false;
    if (paths.length === 0 && folders.length === 0) return true;
    if (await this.checkDisk()) return false;
    const keeps = await this.keeping();
    const ignoreFile = path.join(this.deps.home, IGNORE_FILE);
    const stopped = () => this.db !== db || this.waiting;
    for (const filePath of paths) {
      if (stopped()) return false;
      // The ignore file changed: what it leaves out may have too.
      if (filePath === ignoreFile) {
        void this.lookEverything();
      }
      await this.applyOne(db, filePath, keeps, stopped);
    }
    for (const folder of folders) {
      if (stopped()) return false;
      await this.lookThrough(db, folder, keeps, stopped);
    }
    if (stopped()) return false;
    await this.measure();
    return !stopped();
  }

  /** Lists one path as it is now, or forgets it. */
  private async applyOne(
    db: IndexWriter,
    filePath: string,
    keeps: KeepsFile,
    stopped: () => boolean,
  ): Promise<void> {
    const now = await (this.deps.stat ?? statOnDisk)(filePath);
    if (stopped()) return;
    if (!now) {
      db.removeTree(filePath);
      return;
    }
    if (!keeps(now)) {
      // Left out now: it, and all inside it, goes.
      db.removeTree(filePath);
      return;
    }
    const root = rootOf(filePath, this.roots);
    if (root === filePath) return;
    const known = db.get(filePath);
    db.put([now], this.generation);
    const enters =
      now.folder &&
      planFolder(
        path.basename(filePath),
        path.basename(path.dirname(filePath)),
        this.fullDisk,
      ) === 'enter';
    if (!enters) {
      // A folder that became a file, or one never looked into: nothing
      // listed inside it stays.
      if (known?.folder) db.removeInside(filePath);
      return;
    }
    // A folder new here (made, or moved in) is looked through; one known
    // already has had its own changes heard of.
    if (!known?.folder) {
      await crawl(filePath, {
        read: this.deps.read,
        keeps,
        fullDisk: this.fullDisk,
        breathe: this.deps.breathe,
        put: (entries) => {
          if (!stopped()) db.put(entries, this.generation);
        },
        unreadable: () => {},
        stopped,
      });
    }
  }

  /** Looks through a folder and all inside it again, as a look through
   *  everything does for a folder looked in: what is there now is listed,
   *  and what isn't is forgotten. */
  private async lookThrough(
    db: IndexWriter,
    folder: string,
    keeps: KeepsFile,
    stopped: () => boolean,
  ): Promise<void> {
    const root = rootOf(folder, this.roots);
    if (!root) return;
    if (folder !== root) {
      // The folder itself first: it may be gone, or a file now.
      await this.applyOne(db, folder, keeps, stopped);
      if (stopped()) return;
      const known = db.get(folder);
      if (!known?.folder) return;
      const plan = planFolder(
        path.basename(folder),
        path.basename(path.dirname(folder)),
        this.fullDisk,
      );
      if (plan !== 'enter') return;
    }
    const generation = Math.max(this.generation + 1, this.clock.now());
    this.generation = generation;
    const ended = await crawl(folder, {
      read: this.deps.read,
      keeps,
      fullDisk: this.fullDisk,
      breathe: this.deps.breathe,
      put: (entries) => {
        if (!stopped()) db.put(entries, generation);
      },
      unreadable: (inside) => {
        if (!stopped()) db.keepTree(inside, generation);
      },
      stopped,
    });
    if (ended !== 'done' || stopped()) return;
    db.sweep(
      folder,
      generation,
      this.roots.filter(
        (one) => one !== folder && rootOf(one, [folder]) === folder,
      ),
    );
  }

  /** Looks through everything again after `ms`, watching afresh, unless
   *  a look already waited for comes sooner: a watch lost is never put off
   *  until the weekly look. */
  private lookLater(ms: number): void {
    const due = this.clock.now() + ms;
    if (this.lookTimer && this.lookDue <= due) return;
    this.lookTimer?.();
    const db = this.db;
    this.lookDue = due;
    this.lookTimer = this.clock.wait(ms, () => {
      this.lookTimer = null;
      if (this.db === db && db) void this.lookEverything();
    });
  }

  /** Measures the index on disk, and says so if its size changed: at a
   *  start it is measured off the start's own path, and lands after the
   *  start was reported, so nothing else would say it until the next
   *  change. */
  private async measure(): Promise<void> {
    const db = this.db;
    const before = this.bytes;
    const bytes = await indexBytes(this.deps.dir).catch(() => before);
    // Stopped or deleted meanwhile: what was measured is no longer so.
    if (!db || this.db !== db) return;
    this.bytes = bytes;
    if (bytes !== before) this.report(true);
  }

  private state(): FileIndexState {
    if (this.failed && !this.db) return 'failed';
    if (!this.db) return this.starting ? 'starting' : 'off';
    if (this.waiting) return 'waiting';
    if (this.converting) return 'converting';
    if (this.looking) return 'looking';
    return 'ready';
  }

  /** How it is getting on now. */
  progress(): FileIndexProgress {
    const state = this.state();
    const on = this.db !== null;
    return {
      state,
      files: on ? (this.db?.count() ?? 0) : 0,
      bytes: on ? this.bytes : 0,
      unreadable: on ? this.unreadable : 0,
      firstLook: on && this.firstLook,
      answers: on ? (this.converting ? 'older' : 'current') : null,
      ...(state === 'failed' && this.failed && { message: this.failed }),
    };
  }

  /** Says how it is getting on: at once when `now` or its state changed,
   *  else once REPORT_EVERY_MS has passed since the last. */
  private report(now: boolean): void {
    const tell = this.deps.report;
    if (!tell) return;
    const state = this.state();
    const at = this.clock.now();
    const last = this.reported;
    if (
      now ||
      !last ||
      last.state !== state ||
      at - last.at >= REPORT_EVERY_MS
    ) {
      this.reportLater?.();
      this.reportLater = null;
      this.reported = { state, at };
      tell(this.progress());
      return;
    }
    this.reportLater ??= this.clock.wait(
      REPORT_EVERY_MS - (at - last.at),
      () => {
        this.reportLater = null;
        this.reported = { state: this.state(), at: this.clock.now() };
        tell(this.progress());
      },
    );
  }
}
