// SPDX-License-Identifier: GPL-3.0-or-later
// The file index as the rest of the core sees it: searched for the files
// view, and told when to start, look again, stop or be deleted. It only
// reads the index (./reader.ts). Whatever walks the folders, watches them
// and writes the database is a worker it is handed, which it tells what to
// do through five calls and hears from only through its reports. In the
// app that worker is the index's own process (./client.ts), so that
// indexing never slows the core; nothing here imports what it runs.
//
// Nothing is made, read or started until the person has asked for the
// index. Once they have, it starts as soon as the core is running: on
// the turn after the core's own start, so that start never waits for it,
// or at once when they turn it on or ask it to look again. It runs in a
// process of its own at the lowest priority, so the person's first
// searches don't wait for it either. No Electron import.
import {
  DELETED_LINE,
  type FileIndexProgress,
  type FileIndexStatus,
  filesNote,
  indexRoots,
  lookLine,
  NOTHING_YET,
  type PreparingItem,
  preparingItem,
  statusTelling,
} from '../../../shared/launcher/fileIndex';
import type { FileCandidate } from '../../../shared/launcher/fileRank';
import type { Clock } from '../scheduler';

import { hasFullDiskAccess } from './access';
import { indexFiles } from './layout';
import { type IndexFound, type IndexReading, openIndexReader } from './reader';

/** What walks, watches and writes the index, as the host tells it. */
export interface IndexWorker {
  /** Opens the index, making it if there is none, and keeps it up to
   *  date. False if it couldn't be opened. `fullDisk` is whether Offlane
   *  has Full Disk Access: only then does it look inside the media apps'
   *  libraries, as reading there without it makes macOS ask. */
  start(fullDisk: boolean): Promise<boolean>;
  /** Looks through everything again, with Full Disk Access as it is now. */
  lookAgain(fullDisk: boolean): void;
  /** The folders to look in changed. */
  foldersChanged(): void;
  /** The Offlane folder was chosen, moved or is no longer used. */
  offlaneChanged?(): void;
  /** Stops, noting where a look is, so the next start carries on. */
  stop(): Promise<void>;
  /** Stops and deletes the index, every file of it. */
  erase(): Promise<void>;
}

/** Makes the worker, which tells `report` how it is getting on. */
export type MakeIndexWorker = (
  report: (progress: FileIndexProgress) => void,
) => IndexWorker;

export interface FileIndexHostDeps {
  /** The launcher's folder, where the index is kept. */
  dir: string;
  home: string;
  /** The folders the person added, besides their home folder. */
  folders: () => readonly string[];
  /** Whether the person has asked for the index. */
  asked: () => boolean;
  /** Whether Offlane had Full Disk Access when the index last started,
   *  or the person chose it, and noting that it has now. */
  hadFullDisk: () => boolean;
  sawFullDisk: () => void;
  makeWorker: MakeIndexWorker;
  /** Whether Offlane has Full Disk Access; null when it can't be told. */
  checkAccess?: (home: string) => Promise<boolean | null>;
  openReader?: (dir: string) => IndexReading | null;
  clock?: Clock;
  /** How it stands changed: a Settings page open on it is told. Called at
   *  once for a new state; while only its counts change, at most once a
   *  second during a look and less often otherwise (statusTelling). */
  changed?: () => void;
  /** Writes a line to the core's log. */
  log?: (line: string) => void;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

const NONE: IndexFound = { found: [], capped: false };

export class FileIndexHost {
  private readonly clock: Clock;
  private worker: IndexWorker | null = null;
  /** Whether the worker has been started and not stopped since. */
  private running = false;
  /** Whether the launcher wants it now: on, and not hidden. */
  private on = false;
  /** A start waiting for the core's own start to finish. */
  private delay: (() => void) | null = null;
  private progress: FileIndexProgress = NOTHING_YET;
  private reader: IndexReading | null = null;
  /** While the index is being deleted, nothing opens it. */
  private erasing = false;
  private access: boolean | null = null;
  /** Whether what is left of an index not asked for has been looked for. */
  private tidied = false;
  /** How it stood when Settings was last told, or first looked at, and
   *  when it was told. */
  private told: FileIndexStatus | null = null;
  private toldAt = Number.NEGATIVE_INFINITY;
  /** Telling Settings of counts that changed since, once it is time. */
  private tellLater: (() => void) | null = null;
  /** When the look under way was seen to start, for the log. */
  private lookStartedAt: number | null = null;
  /** Stopped with the core: Settings is told nothing more. */
  private quiet = false;
  /** Whether the person asked for a look that hasn't ended yet: main
   *  search says so while it runs. */
  private askedToLook = false;
  /** Asked while a look already ran: the worker looks again once that one
   *  ends, and that next look is the one asked for. */
  private askedAfter = false;

  constructor(private readonly deps: FileIndexHostDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /**
   * Keeps the index going while `on` and asked for; stops it otherwise.
   * Started at once with `now` (the person just turned it on), else on the
   * next turn, once whatever called this, such as the core's own start,
   * has finished.
   */
  async sync(on: boolean, now = false): Promise<void> {
    // How it stands before the first change is what the screen was given
    // as it joined: only what changes from here is told.
    this.told ??= this.status();
    this.on = on;
    this.quiet = false;
    if (!on || !this.deps.asked()) {
      this.cancelDelay();
      if (this.running) await this.stopWorker();
      if (!this.deps.asked()) await this.tidy();
      this.tellChange();
      return;
    }
    if (this.running) return;
    if (now) {
      this.cancelDelay();
      await this.startWorker();
      return;
    }
    this.delay ??= this.clock.wait(0, () => {
      this.delay = null;
      this.startWorker().catch((error) =>
        console.error('[launcher] The file index couldn’t be started:', error),
      );
    });
    this.tellChange();
  }

  /**
   * Deletes what is left of an index that isn't asked for, once a run: the
   * core quit while deleting it, say. The worker deletes it, as the one
   * that writes it; it is made only if there is something to delete.
   */
  private async tidy(): Promise<void> {
    if (this.tidied || this.erasing) return;
    this.tidied = true;
    if ((await indexFiles(this.deps.dir)).length === 0) return;
    if (this.deps.asked()) return;
    await this.erase();
  }

  private cancelDelay(): void {
    this.delay?.();
    this.delay = null;
  }

  private async startWorker(): Promise<void> {
    if (this.running || this.erasing || !this.on || !this.deps.asked()) return;
    this.running = true;
    this.worker ??= this.deps.makeWorker((progress) => this.heard(progress));
    // Access is checked at each start, never remembered: an update signed
    // otherwise, or the person, may have taken it away. The worker is told,
    // as what it looks inside depends on it.
    const fullDisk = await this.checkAccess();
    // Stopped, or being deleted, while it was checked.
    if (!this.running) return;
    await this.worker.start(fullDisk);
  }

  /** Whether Offlane has Full Disk Access now: noted for Settings, and
   *  told at once if found on or lost. False where it can't be told. */
  private async checkAccess(): Promise<boolean> {
    try {
      this.access = await (this.deps.checkAccess ?? hasFullDiskAccess)(
        this.deps.home,
      );
    } catch {
      this.access = null;
    }
    if (this.access) this.deps.sawFullDisk();
    this.tellChange();
    return this.access === true;
  }

  private async stopWorker(): Promise<void> {
    this.running = false;
    this.askedToLook = false;
    this.askedAfter = false;
    await this.worker?.stop();
  }

  /** What the worker said of itself. The file that answers may have
   *  changed: it is opened again at the next search. */
  private heard(progress: FileIndexProgress): void {
    const before = this.progress;
    this.progress = progress;
    if (before.answers !== progress.answers) this.closeReader();
    const now = this.clock.now();
    const took = this.lookStartedAt === null ? null : now - this.lookStartedAt;
    const line = lookLine(before, progress, took);
    if (line) this.write(line);
    if (progress.state !== 'looking') {
      // The look the person asked for has ended, or stopped part way;
      // or the one before it has, and theirs comes next.
      if (before.state === 'looking') {
        this.askedToLook = this.askedAfter;
        this.askedAfter = false;
      }
      this.lookStartedAt = null;
    } else if (before.state !== 'looking') this.lookStartedAt = now;
    this.tellChange();
  }

  private write(line: string): void {
    try {
      (this.deps.log ?? ((one) => console.info(`[launcher] ${one}`)))(line);
    } catch {
      // A log that can't be written never stops the index.
    }
  }

  /**
   * Tells Settings how the index stands, if that changed since it was last
   * told: at once for a new state, else once the wait statusTelling gives
   * has passed since the last telling, so that a look's every batch, or
   * every file the person saves, isn't told.
   */
  private tellChange(): void {
    const changed = this.deps.changed;
    if (!changed || this.quiet) return;
    const status = this.status();
    // Never synced, as when deleted with the launcher off: nothing to
    // compare with, and so nothing new.
    if (!this.told) {
      this.told = status;
      return;
    }
    const after = statusTelling(this.told, status);
    if (after === null) return;
    const wait = after === 0 ? 0 : this.toldAt + after - this.clock.now();
    if (wait > 0) {
      this.tellLater ??= this.clock.wait(wait, () => {
        this.tellLater = null;
        this.tellChange();
      });
      return;
    }
    this.cancelTellLater();
    this.told = status;
    this.toldAt = this.clock.now();
    try {
      changed();
    } catch (error) {
      console.warn(
        '[launcher] Settings couldn’t be told of the file index:',
        error,
      );
    }
  }

  private cancelTellLater(): void {
    this.tellLater?.();
    this.tellLater = null;
  }

  private closeReader(): void {
    this.reader?.close();
    this.reader = null;
  }

  /** The index, open for reading; null when there is none to read, or it
   *  hasn't been asked for. */
  private reading(): IndexReading | null {
    if (this.erasing || !this.deps.asked()) return null;
    this.reader ??= (this.deps.openReader ?? openIndexReader)(this.deps.dir);
    return this.reader;
  }

  /** Whether the index has been asked for, and so may be searched. */
  asked(): boolean {
    return this.deps.asked();
  }

  /** What may match `text`, unranked; inside `within` when given. A file
   *  that can't be read gives nothing, and is opened again next time. */
  search(text: string, within: string | null): IndexFound {
    const reader = this.reading();
    if (!reader) return NONE;
    try {
      return reader.search(text, within);
    } catch (error) {
      console.warn('[launcher] The file index couldn’t be searched:', error);
      this.closeReader();
      return NONE;
    }
  }

  /** The newest files, newest first; inside `within` when given. */
  newest(limit: number, within: string | null): FileCandidate[] {
    const reader = this.reading();
    if (!reader) return [];
    try {
      return reader.newest(limit, within);
    } catch (error) {
      console.warn('[launcher] The file index couldn’t be read:', error);
      this.closeReader();
      return [];
    }
  }

  private accessLost(): boolean {
    return this.access === false && this.deps.hadFullDisk();
  }

  /** The files view's line above what was found, if any. */
  note(capped: boolean): string | undefined {
    return filesNote({
      asked: this.deps.asked(),
      progress: this.progress,
      accessLost: this.accessLost(),
      capped,
    });
  }

  /** What main search shows first while the index looks for the person,
   *  if it does: the first look, or one they asked for. */
  preparing(): PreparingItem | null {
    if (this.erasing || !this.deps.asked() || !this.running) return null;
    return preparingItem(this.progress, this.askedToLook);
  }

  /** How it stands, for Settings › Launcher › File Search. */
  status(): FileIndexStatus {
    const progress = this.progress;
    const asked = this.deps.asked();
    const state =
      progress.state === 'off' && asked && this.on && this.delay
        ? 'starting'
        : progress.state;
    return {
      state,
      files: progress.files,
      bytes: progress.bytes,
      unreadable: progress.unreadable,
      folders: indexRoots(this.deps.home, this.deps.folders()),
      asked,
      firstLook: progress.firstLook,
      fullDiskAccess: this.access,
      accessLost: this.accessLost(),
      ...(progress.message && { message: progress.message }),
    };
  }

  /** Looks through everything again: started at once if it isn't. Access
   *  is checked again first, so a look asked for once the person has given
   *  Full Disk Access looks where it now allows. */
  async lookAgain(): Promise<void> {
    if (!this.deps.asked()) return;
    if (this.running) {
      // Said in main search until the look ends. A start, below, only
      // carries on a first look, which is said anyway.
      this.askedToLook = true;
      this.askedAfter = this.progress.state === 'looking';
      const fullDisk = await this.checkAccess();
      if (this.running) this.worker?.lookAgain(fullDisk);
    } else await this.sync(this.on, true);
    this.tellChange();
  }

  /** The folders to look in changed. */
  foldersChanged(): void {
    if (this.running) this.worker?.foldersChanged();
  }

  /** The Offlane folder was chosen, moved or is no longer used: only the
   *  old place and the new one are looked through again. Not running, the
   *  next start sees to it. */
  offlaneChanged(): void {
    if (this.running) this.worker?.offlaneChanged?.();
  }

  /**
   * Deletes the index, every file of it: the read connection is closed
   * first, then the worker stops and deletes. Asking for the index again
   * starts it afresh.
   */
  async erase(): Promise<void> {
    this.cancelDelay();
    this.erasing = true;
    try {
      this.closeReader();
      this.running = false;
      this.worker ??= this.deps.makeWorker((progress) => this.heard(progress));
      await this.worker.erase();
      this.write(DELETED_LINE);
    } finally {
      this.erasing = false;
      this.progress = NOTHING_YET;
      this.access = null;
      this.lookStartedAt = null;
      this.askedToLook = false;
      this.askedAfter = false;
      this.closeReader();
      this.tellChange();
    }
  }

  /** Stops it, as the core stops: a look under way is noted, to carry on
   *  next time. */
  async stop(): Promise<void> {
    this.on = false;
    this.cancelDelay();
    // Nothing more is told as the core stops.
    this.cancelTellLater();
    this.quiet = true;
    this.closeReader();
    if (this.running) await this.stopWorker();
  }
}
