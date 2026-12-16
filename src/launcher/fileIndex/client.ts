// SPDX-License-Identifier: GPL-3.0-or-later
// The file index's own process, as the core sees it: the worker the host
// (./host.ts) tells what to do. Everything that walks the folders, watches
// them and writes the index runs in that process (./process.ts), so that
// indexing never slows the core; the core only reads the index, on a
// connection of its own, and hears how it is getting on from the process's
// reports. Nothing here imports what walks, watches or writes.
//
// The process is started only when the host starts the index, or deletes
// it: never while the index is off or hasn't been asked for. One that ends
// unasked, or stops answering, is started again after 1 s, 5 s and then
// 30 s; after three such restarts within ten minutes it is left stopped,
// Settings says so, and the files view searches what is already listed.
// The person asking again (turning it on, Look Again) tries afresh. Only
// one process runs at a time: a new one starts only once the last has
// ended.
//
// How a process is started is passed in: the core's own wrapper of
// Electron's `utilityProcess.fork`, or in tests a Node child or a stand-in
// in this process. No Electron import.
import path from 'node:path';

import { brand } from '../../../shared/brand';
import {
  type FileIndexProgress,
  NOTHING_YET,
} from '../../../shared/launcher/fileIndex';
import {
  checkFromIndexProcess,
  type FromIndexProcess,
  type ToIndexProcess,
} from '../../../shared/launcher/fileIndexMessages';
import { appProcesses } from '../../appProcesses';
import type { Clock } from '../scheduler';

import { eraseIndex } from './erase';
import type { IndexWorker } from './host';

/** A started process, as Electron's UtilityProcess is. */
export interface IndexProcessHandle {
  /** Its process id, once it has one: one that ignores being told to end
   *  is ended outright by it. */
  readonly pid?: number | undefined;
  postMessage(message: unknown): void;
  kill(): boolean | void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
}

/** The waits after each restart in a row, in ms. */
export const RESTART_AFTER_MS = [1_000, 5_000, 30_000] as const;
/** Restarts this close together, and no more are tried. */
export const RESTARTS_WITHIN_MS = 10 * 60_000;
/** How long a process told to stop has to end, before it is ended. */
export const STOP_WITHIN_MS = 3_000;
/** How long a process has to answer a start or a delete. */
export const ANSWER_WITHIN_MS = 30_000;
/** How often it is asked whether it is still there… */
export const PING_EVERY_MS = 30_000;
/** …and how long it has to say so, before it is ended and started again. */
export const PONG_WITHIN_MS = 60_000;

/** What Settings says once no more restarts are tried. */
export const STOPPED_WORKING = 'File search stopped working.';
/** What Settings says where the index couldn't be deleted. */
export const NOT_DELETED = 'The file index couldn’t be deleted.';
/** What Settings says where the process can't be started at all. */
export const CANT_START = 'File search couldn’t be started.';

export interface IndexProcessDeps {
  /** Starts the process; may throw (the core is stopping, say). */
  fork: () => IndexProcessHandle;
  /** The launcher's folder, where the index is kept. */
  dir: string;
  home: string;
  /** The folders the person added, besides their home folder. */
  folders: () => readonly string[];
  /** The Offlane folder, when one is chosen. */
  offlane?: () => string | null;
  /** Told how the index is getting on. */
  report: (progress: FileIndexProgress) => void;
  clock?: Clock;
}

/** The process's file, built beside the core's own bundle (see
 *  scripts/build.ts). */
export const INDEX_WORKER_FILE = 'file-index-worker.cjs';

/** The process's heap, in MB: it holds a batch of names at a time, and
 *  SQLite's own cache is kept small apart from it. */
const HEAP_MB = 128;

/**
 * Starts the index's process from the app's own binary and the core's own
 * files. Throws where the core runs outside the app, as in tests, which
 * start it some other way.
 */
export function forkIndexProcess(): IndexProcessHandle {
  const app = appProcesses();
  if (!app) throw new Error('The file index only runs in the app.');
  return app.fork(path.join(__dirname, INDEX_WORKER_FILE), [], {
    serviceName: `${brand.productName} File Index`,
    execArgv: [`--max-old-space-size=${HEAP_MB}`],
  });
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** One process, from its start to its end. */
interface Running {
  handle: IndexProcessHandle;
  /** Settles as it ends. */
  ended: Promise<void>;
  /** Whether the core asked it to end: its end is no failure. */
  ending: boolean;
  /** Who waits for which answer. */
  waiting: Map<FromIndexProcess['type'], (message: FromIndexProcess) => void>;
  /** Stops the asking whether it is there. */
  unping: () => void;
  /** Ends it outright, if it hasn't ended once told to. */
  force: (() => void) | null;
}

export class IndexProcess implements IndexWorker {
  private readonly clock: Clock;
  private running: Running | null = null;
  /** Whether the host wants it running. */
  private wanted = false;
  /** When it was restarted lately, after ending unasked. */
  private restarts: number[] = [];
  private restartLater: (() => void) | null = null;
  /** What it last said of the index, kept across its restarts. */
  private last: FileIndexProgress = NOTHING_YET;
  /** Whether Offlane has Full Disk Access, as the host last said: a
   *  process started again is told the same. */
  private fullDisk = false;

  constructor(private readonly deps: IndexProcessDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** Whether a process is running now, for tests. */
  get alive(): boolean {
    return this.running !== null;
  }

  private tell(progress: FileIndexProgress): void {
    this.last = progress;
    this.deps.report(progress);
  }

  private send(running: Running, message: ToIndexProcess): void {
    try {
      running.handle.postMessage(message);
    } catch {
      // It has ended, which its exit tells.
    }
  }

  /** The answer of type `type`, or null if it ends or takes too long. */
  private answer(
    running: Running,
    type: FromIndexProcess['type'],
    withinMs: number,
  ): Promise<FromIndexProcess | null> {
    return new Promise((resolve) => {
      let done = false;
      const settle = (message: FromIndexProcess | null) => {
        if (done) return;
        done = true;
        cancel();
        running.waiting.delete(type);
        resolve(message);
      };
      const cancel = this.clock.wait(withinMs, () => settle(null));
      running.waiting.set(type, settle);
      void running.ended.then(() => settle(null));
    });
  }

  /** The process running, or one started once the last has ended. Null
   *  if it couldn't be started. */
  private async launch(): Promise<Running | null> {
    while (this.running?.ending) await this.running.ended;
    if (this.running) return this.running;
    let handle: IndexProcessHandle;
    try {
      handle = this.deps.fork();
    } catch (error) {
      console.error('[launcher] The file index couldn’t be started:', error);
      return null;
    }
    let ended!: () => void;
    const running: Running = {
      handle,
      ended: new Promise((resolve) => {
        ended = resolve;
      }),
      ending: false,
      waiting: new Map(),
      unping: () => {},
      force: null,
    };
    this.running = running;
    handle.on('message', (raw) => this.heard(running, raw));
    handle.on('exit', () => {
      running.unping();
      running.force?.();
      if (this.running === running) this.running = null;
      ended();
      if (!running.ending) this.endedUnasked();
    });
    this.ping(running);
    return running;
  }

  /** What the process said. Anything it says shows it is still there. */
  private heard(running: Running, raw: unknown): void {
    if (this.running !== running) return;
    if (!running.ending) this.ping(running);
    const message = checkFromIndexProcess(raw);
    if (!message) {
      console.warn('[launcher] The file index said something it shouldn’t.');
      return;
    }
    if (message.type === 'progress') {
      this.tell(message.progress);
      return;
    }
    running.waiting.get(message.type)?.(message);
  }

  /** Asks it every PING_EVERY_MS whether it is still there; one that says
   *  nothing for PONG_WITHIN_MS is ended, and so started again. */
  private ping(running: Running): void {
    running.unping();
    let quiet: (() => void) | null = null;
    const ask = this.clock.wait(PING_EVERY_MS, () => {
      this.send(running, { type: 'ping' });
      quiet = this.clock.wait(PONG_WITHIN_MS, () => {
        console.error('[launcher] The file index stopped answering.');
        this.kill(running);
      });
    });
    running.unping = () => {
      ask();
      quiet?.();
    };
  }

  /** Tells it to end; one still there STOP_WITHIN_MS later, busy past
   *  hearing it, is ended outright. */
  private kill(running: Running): void {
    try {
      running.handle.kill();
    } catch {
      // Already gone.
    }
    running.force ??= this.clock.wait(STOP_WITHIN_MS, () => {
      const { pid } = running.handle;
      if (!pid) return;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone meanwhile.
      }
    });
  }

  /** It ended without being asked: started again after a wait, unless it
   *  has been too often lately. */
  private endedUnasked(): void {
    if (!this.wanted) return;
    const now = this.clock.now();
    this.restarts = this.restarts.filter((at) => now - at < RESTARTS_WITHIN_MS);
    if (this.restarts.length >= RESTART_AFTER_MS.length) {
      console.error('[launcher] The file index kept stopping; left stopped.');
      this.wanted = false;
      this.tell({
        ...this.last,
        state: 'failed',
        firstLook: false,
        message: STOPPED_WORKING,
      });
      return;
    }
    const waitMs = RESTART_AFTER_MS[this.restarts.length];
    this.restarts.push(now);
    console.warn(
      `[launcher] The file index ended; starting it again in ${waitMs / 1000} s.`,
    );
    this.tell({ ...this.last, state: 'starting' });
    this.restartLater?.();
    this.restartLater = this.clock.wait(waitMs, () => {
      this.restartLater = null;
      if (this.wanted) {
        this.open().catch((error) =>
          console.error('[launcher] The file index couldn’t restart:', error),
        );
      }
    });
  }

  private cancelRestart(): void {
    this.restartLater?.();
    this.restartLater = null;
  }

  /** Starts a process if none runs, and tells it to keep the index. */
  private async open(): Promise<boolean> {
    const running = await this.launch();
    if (!this.wanted) {
      // Turned off while it started.
      if (running) await this.end(running, 'stop');
      return false;
    }
    if (!running) {
      this.wanted = false;
      this.tell({ ...NOTHING_YET, state: 'failed', message: CANT_START });
      return false;
    }
    const ready = this.answer(running, 'ready', ANSWER_WITHIN_MS);
    this.send(running, {
      type: 'start',
      dir: this.deps.dir,
      home: this.deps.home,
      folders: [...this.deps.folders()],
      fullDisk: this.fullDisk,
      offlane: this.offlane(),
    });
    const said = await ready;
    if (!said && this.running === running && !running.ending) {
      // No answer in time: it is ended, and so started again.
      this.kill(running);
    }
    return said?.type === 'ready' && said.ok;
  }

  /** Opens the index in its process, and keeps it up to date. */
  start(fullDisk: boolean): Promise<boolean> {
    this.wanted = true;
    this.fullDisk = fullDisk;
    // Asked for afresh: restarts lately are no reason not to try.
    this.restarts = [];
    this.cancelRestart();
    return this.open();
  }

  lookAgain(fullDisk: boolean): void {
    this.fullDisk = fullDisk;
    if (this.running) {
      this.send(this.running, { type: 'lookAgain', fullDisk });
      return;
    }
    // Left stopped after failing: the person asking tries again.
    if (!this.restartLater) {
      this.start(fullDisk).catch((error) =>
        console.error('[launcher] The file index couldn’t restart:', error),
      );
    }
  }

  foldersChanged(): void {
    if (this.running) {
      this.send(this.running, {
        type: 'folders',
        folders: [...this.deps.folders()],
      });
    }
  }

  /** The Offlane folder to tell the process of: one that can't be read
   *  is none, so the index never waits on whoever keeps it. */
  private offlane(): string | null {
    try {
      return this.deps.offlane?.() ?? null;
    } catch {
      return null;
    }
  }

  offlaneChanged(): void {
    if (this.running) {
      this.send(this.running, { type: 'offlane', folder: this.offlane() });
    }
  }

  /** Tells `running` to stop or delete, and waits for it to end: ended
   *  outright if it takes longer than it should. Whether it said it did. */
  private async end(
    running: Running,
    how: 'stop' | 'delete',
  ): Promise<FromIndexProcess | null> {
    running.ending = true;
    running.unping();
    const said = this.answer(
      running,
      how === 'stop' ? 'stopped' : 'deleted',
      how === 'stop' ? STOP_WITHIN_MS : ANSWER_WITHIN_MS,
    );
    const failed =
      how === 'delete' ? this.answer(running, 'error', ANSWER_WITHIN_MS) : null;
    if (how === 'stop') this.send(running, { type: 'stop' });
    else this.send(running, { type: 'delete', dir: this.deps.dir });
    const first = await Promise.race(failed ? [said, failed] : [said]);
    // It ends of itself once it has answered; past STOP_WITHIN_MS more, it
    // is ended.
    const late = this.clock.wait(STOP_WITHIN_MS, () => this.kill(running));
    if (!first) this.kill(running);
    await running.ended;
    late();
    return first;
  }

  /** Stops it, noting where a look is, so the next start carries on. */
  async stop(): Promise<void> {
    this.wanted = false;
    this.cancelRestart();
    const running = this.running;
    if (running && !running.ending) await this.end(running, 'stop');
    else if (running) await running.ended;
    this.tell(NOTHING_YET);
  }

  /**
   * Stops it and deletes the index, every file of it. The process does it,
   * as the index's one writer; one that can't be started, or ends without
   * saying it did, leaves it to the core, once it has ended. Throws if the
   * index couldn't be deleted.
   */
  async erase(): Promise<void> {
    this.wanted = false;
    this.cancelRestart();
    const running = await this.launch();
    const said = running ? await this.end(running, 'delete') : null;
    this.last = NOTHING_YET;
    if (said?.type === 'error') {
      this.deps.report(NOTHING_YET);
      // Said in the core's own words, whatever the process sent.
      throw new Error(NOT_DELETED);
    }
    if (said?.type !== 'deleted') await eraseIndex(this.deps.dir);
    this.deps.report(NOTHING_YET);
  }
}
