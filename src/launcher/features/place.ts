// SPDX-License-Identifier: GPL-3.0-or-later
// Whether the panel keeps its place while it is hidden: what was typed, the
// view it was in, and what was found for them. Settings › Launcher says for
// how long. The one owner of that: a face asks as it shows, and draws what
// it had or main search accordingly, so two faces can't disagree, and what
// was found is forgotten here once the time is up, shown again or not. No
// Electron import, so unit tests can load it.
import {
  type ReturnAfter,
  returnsToSearch,
} from '../../../shared/launcher/panel';

export interface PlaceDeps {
  /** How long the place is kept, as Settings says now. */
  after: () => ReturnAfter;
  /** Forgets what was found for the show before: the place is lost. */
  forget: () => void;
  now?: () => number;
  /** Timers, for the tests to fake. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export class Place {
  /** When the panel hid with its place kept; null while it shows, or once
   *  the place is lost. */
  private hiddenAt: number | null = null;
  private timer: unknown = null;

  constructor(private readonly deps: PlaceDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private lose(): void {
    if (this.timer !== null) {
      (this.deps.clearTimer ?? ((timer) => clearTimeout(timer as never)))(
        this.timer,
      );
    }
    this.timer = null;
    if (this.hiddenAt === null) return;
    this.hiddenAt = null;
    this.deps.forget();
  }

  /**
   * The panel has hidden. Whether its place is kept: if not, what was found
   * is forgotten now, as it always was. If so, it is forgotten when the
   * time is up, so nothing found for a panel nobody came back to is kept
   * longer than Settings says.
   */
  hidden(): boolean {
    const after = this.deps.after();
    this.lose();
    if (returnsToSearch(after, 0)) {
      this.deps.forget();
      return false;
    }
    this.hiddenAt = this.now();
    if (after !== 'never') {
      const set =
        this.deps.setTimer ??
        ((fn, ms) => {
          const timer = setTimeout(fn, ms);
          // Never what keeps the core running.
          timer.unref();
          return timer;
        });
      this.timer = set(() => {
        this.timer = null;
        this.lose();
      }, after * 1000);
    }
    return true;
  }

  /**
   * The panel is about to show. Whether it shows what it had: the place was
   * kept, and the time isn't up by the setting as it is now. The clock is
   * asked rather than the timer trusted, as a timer stands still while the
   * Mac sleeps.
   */
  shown(): boolean {
    if (this.hiddenAt === null) return false;
    const kept = !returnsToSearch(
      this.deps.after(),
      this.now() - this.hiddenAt,
    );
    if (kept) {
      // Showing: nothing is forgotten until it hides again.
      if (this.timer !== null) {
        (this.deps.clearTimer ?? ((timer) => clearTimeout(timer as never)))(
          this.timer,
        );
      }
      this.timer = null;
      this.hiddenAt = null;
    } else this.lose();
    return kept;
  }

  /** The setting changed, the launcher was turned off, or everything was
   *  reset: a place kept is lost. */
  drop(): void {
    this.lose();
  }
}
