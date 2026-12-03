// Calls a function at most once in a while, the last call always coming
// through at the end of the wait, so what it shows is never left stale. No
// Electron, Node or React imports, so main, pages and unit tests load it.

export interface ThrottleTimers {
  now: () => number;
  set: (fn: () => void, ms: number) => unknown;
  clear: (timer: unknown) => void;
}

const realTimers: ThrottleTimers = {
  now: Date.now,
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export class Throttle {
  private last = -Infinity;
  private waiting: unknown = null;

  constructor(
    private readonly fn: () => void,
    private readonly ms: number,
    private readonly timers: ThrottleTimers = realTimers,
  ) {}

  /** Calls it now, if it wasn't called within the wait; else once the wait
   *  is over, however many times this is asked meanwhile. */
  call(): void {
    if (this.waiting !== null) return;
    const due = this.last + this.ms - this.timers.now();
    if (due <= 0) return this.run();
    this.waiting = this.timers.set(() => {
      this.waiting = null;
      this.run();
    }, due);
  }

  /** Calls it now, whatever the wait, and drops any call still to come. */
  flush(): void {
    this.cancel();
    this.run();
  }

  /** Drops any call still to come. */
  cancel(): void {
    if (this.waiting === null) return;
    this.timers.clear(this.waiting);
    this.waiting = null;
  }

  private run(): void {
    this.last = this.timers.now();
    this.fn();
  }
}
