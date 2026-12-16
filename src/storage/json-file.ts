// A JSON file with debounced, atomic writes (temp file, then rename), so a
// crash never leaves half-written JSON. During a download the job list
// changes many times a second, but the disk is written at most once per
// `debounceMs`. A write the disk refuses is kept and tried again.
//
// It is read as kept.ts says: a file in a newer form is never written over,
// and one that can't be read is set aside before anything takes its place.
import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { writeJsonAtomic } from '../files';
import { type Form, type Opened, openKeptSync } from './kept';

export class JsonFile<T> {
  private timer: NodeJS.Timeout | null = null;
  private pending: T | null = null;
  /** Set when the file is to be left as it is: it is never written. */
  private heldBack = false;
  /** How the file was found when it was last read. */
  private foundAs: Opened['state'] = 'missing';

  constructor(
    private readonly file: string,
    private readonly debounceMs = 1000,
    private readonly form: Form = {},
    /** Told of each change asked to be written, as it is asked. */
    private readonly onWrite?: () => void,
  ) {
    mkdirSync(path.dirname(file), { recursive: true });
  }

  /** The parsed contents, or `fallback` if the file is missing, can't be
   *  read (it is set aside), or is in a newer form (it is then never
   *  written by this one). */
  read(fallback: T): T {
    const opened = openKeptSync(this.file, this.form);
    this.foundAs = opened.state;
    if (opened.state === 'held') this.heldBack = true;
    return opened.state === 'read' ? (opened.value as T) : fallback;
  }

  /** Whether the file is left as it is, and nothing is saved to it. */
  get held(): boolean {
    return this.heldBack;
  }

  /** How the file was found when it was last read: whole, not there, set
   *  aside as it couldn't be read, or left as a newer Offlane's. */
  get found(): Opened['state'] {
    return this.foundAs;
  }

  /** Schedules a write; calls within the debounce window collapse into one. */
  write(value: T): void {
    try {
      this.onWrite?.();
    } catch {
      // Whoever is told is never a reason not to keep the change.
    }
    if (this.heldBack) return;
    this.pending = value;
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.debounceMs);
    }
  }

  /**
   * Writes now; call on quit so the last state isn't lost. A write that
   * fails (the disk full) never throws, as it may run from a timer: the
   * file keeps what it had, the state stays pending, and it is tried again
   * after the debounce, or at the next write or flush.
   */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pending === null || this.heldBack) return;
    try {
      writeJsonAtomic(this.file, this.pending);
      this.pending = null;
    } catch (error) {
      console.error(
        `Couldn't save ${path.basename(this.file)} (${(error as NodeJS.ErrnoException).code ?? 'error'}).`,
      );
      this.timer = setTimeout(
        () => this.flush(),
        Math.max(this.debounceMs, 1000),
      );
      // A try that waits for space must not keep a stopping process alive.
      this.timer.unref();
    }
  }
}
