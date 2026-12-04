// A JSON file with debounced, atomic writes (temp file, then rename), so a
// crash never leaves half-written JSON. During a download the job list
// changes many times a second, but the disk is written at most once per
// `debounceMs`. A write the disk refuses is kept and tried again.
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { writeJsonAtomic } from '../files';

export class JsonFile<T> {
  private timer: NodeJS.Timeout | null = null;
  private pending: T | null = null;

  constructor(
    private readonly file: string,
    private readonly debounceMs = 1000,
  ) {
    mkdirSync(path.dirname(file), { recursive: true });
  }

  /** The parsed contents, or `fallback` if the file is missing or corrupt. */
  read(fallback: T): T {
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as T;
    } catch {
      return fallback;
    }
  }

  /** Schedules a write; calls within the debounce window collapse into one. */
  write(value: T): void {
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
    if (this.pending === null) return;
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
