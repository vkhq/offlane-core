// SPDX-License-Identifier: GPL-3.0-or-later
// A small file that says the core has tool jobs queued or running, for a
// program that can't ask the core itself. Something that replaces Offlane
// beneath it (a package manager's update script, say) can't reach the
// socket, as only signed Offlane processes are let in, so the core keeps
// `core-busy.json` in the person's data folder while any tool job is queued
// or running, and removes it once none is, as it stops, and as it starts.
//
// It says only `{"pid": <the core's pid>, "jobs": <how many>}`: no tools,
// files, paths or who started them, as any program of the person's can read
// it. It is written whole (a temporary file beside it, then a rename), so a
// reader never sees half of it, and only when the count changes, never for
// a job's progress.
//
// A reader must treat a file whose pid isn't a living process as not busy:
// a core that crashed, or was killed, leaves its file behind, and it is only
// taken away when the next core starts.
//
// A write that fails is logged, once until one works again, and never
// reaches the queue: a job never stops because this file couldn't be kept.
//
// No Electron here: main.ts gives it the folder and the core's pid.

import {
  closeSync,
  fchmodSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

/** The file's name, in the person's data folder. */
export const BUSY_FILE = 'core-busy.json';

/** What the file holds. */
export type Busy = { pid: number; jobs: number };

/** What to do with the file as the count of jobs changes. */
export type BusyStep =
  | { kind: 'write'; busy: Busy }
  | { kind: 'remove' }
  | { kind: 'none' };

/**
 * What to do with the file when the jobs queued or running go from `was` to
 * `now` (0 meaning the file isn't there): written when the count changes to
 * any other than 0, removed when it falls to 0, and left as it is when it
 * hasn't changed. A count that isn't a whole number of 0 or more is taken
 * as 0, so nothing odd is ever written.
 */
export function busyStep(was: number, now: number, pid: number): BusyStep {
  const count = Number.isSafeInteger(now) && now > 0 ? now : 0;
  if (count === was) return { kind: 'none' };
  if (count === 0) return { kind: 'remove' };
  return { kind: 'write', busy: { pid, jobs: count } };
}

/** The file's text: exactly the pid and the count, nothing more. */
export function busyText({ pid, jobs }: Busy): string {
  return `${JSON.stringify({ pid, jobs })}\n`;
}

/** The pid a file's text names, or null when it names none. */
export function busyPid(text: string): number | null {
  try {
    const read: unknown = JSON.parse(text);
    if (read === null || typeof read !== 'object') return null;
    const { pid } = read as { pid?: unknown };
    return Number.isSafeInteger(pid) && (pid as number) > 0
      ? (pid as number)
      : null;
  } catch {
    return null;
  }
}

/** A temporary file this module writes on the way to the real one. */
const PARTIAL = /^core-busy\.json\.\d+\.partial$/;

export interface BusyFileDeps {
  /** The person's data folder, where the file is kept. */
  dir: string;
  /** The core's own pid, which the file names. */
  pid: number;
  log: (line: string) => void;
}

/**
 * The core's busy file. It does nothing until `open()`, called once the core
 * has the socket and so is the one core: a core that finds another running
 * must never touch that one's file. `close()` gives it up for good.
 */
export class BusyFile {
  readonly #deps: BusyFileDeps;
  readonly #file: string;
  readonly #partial: string;
  #open = false;
  #closed = false;
  /** The count the file says now; 0 when there is no file. */
  #jobs = 0;
  /** A failure was logged, and none is again until a write works. */
  #failing = false;

  constructor(deps: BusyFileDeps) {
    this.#deps = deps;
    this.#file = path.join(deps.dir, BUSY_FILE);
    this.#partial = `${this.#file}.${deps.pid}.partial`;
  }

  /** The file's path. */
  get file(): string {
    return this.#file;
  }

  /**
   * Takes the file on, as the one core: one left by a core that crashed, and
   * any half-written one, is removed. Called before the core's work starts,
   * so nothing is queued yet; the queue says when something is.
   */
  open(): void {
    if (this.#open || this.#closed) return;
    this.#open = true;
    this.#try('A stale busy file couldn’t be removed', () => {
      rmSync(this.#file, { force: true });
      for (const name of readdirSync(this.#deps.dir)) {
        if (PARTIAL.test(name)) {
          rmSync(path.join(this.#deps.dir, name), { force: true });
        }
      }
    });
    this.#jobs = 0;
  }

  /** The jobs queued or running are now `jobs`. Never throws. */
  set(jobs: number): void {
    if (!this.#open || this.#closed) return;
    const step = busyStep(this.#jobs, jobs, this.#deps.pid);
    if (step.kind === 'none') return;
    if (step.kind === 'remove') {
      this.#jobs = 0;
      this.#try('The busy file couldn’t be removed', () =>
        rmSync(this.#file, { force: true }),
      );
      return;
    }
    // Taken as written even if it fails, so the next change tries again and
    // a fall to 0 still removes whatever is there.
    this.#jobs = step.busy.jobs;
    this.#try(
      'The busy file couldn’t be written',
      () => this.#write(busyText(step.busy)),
      true,
    );
  }

  /**
   * The core is stopping: the file is removed, if it is still this core's,
   * and nothing is written again. Never throws.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (!this.#open) return;
    this.#try('The busy file couldn’t be removed', () => {
      rmSync(this.#partial, { force: true });
      let text: string;
      try {
        text = readFileSync(this.#file, 'utf8');
      } catch {
        return;
      }
      // One another core has written since is that one's to remove.
      if (busyPid(text) === this.#deps.pid) rmSync(this.#file, { force: true });
    });
    this.#jobs = 0;
  }

  /** Writes `text` whole: to a temporary file beside it, then renamed. */
  #write(text: string) {
    // Made afresh, so a link left in its place is never written through.
    rmSync(this.#partial, { force: true });
    const fd = openSync(this.#partial, 'wx', 0o644);
    try {
      try {
        // The mode given above is narrowed by the process's umask; the file
        // is meant to be readable by anything of the person's.
        fchmodSync(fd, 0o644);
        writeSync(fd, text);
      } finally {
        closeSync(fd);
      }
      renameSync(this.#partial, this.#file);
    } catch (error) {
      // A disk that filled up leaves no half-written file behind.
      rmSync(this.#partial, { force: true });
      throw error;
    }
  }

  /** Runs `fn`; a failure is logged once until a write works again (a
   *  removal works even with the folder gone, so it says nothing). */
  #try(what: string, fn: () => void, writing = false) {
    try {
      fn();
      if (writing) this.#failing = false;
    } catch (error) {
      if (this.#failing) return;
      this.#failing = true;
      const code = (error as { code?: unknown } | null)?.code;
      this.#deps.log(`${what}${typeof code === 'string' ? ` (${code})` : ''}.`);
    }
  }
}
