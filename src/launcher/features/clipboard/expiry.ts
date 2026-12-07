// SPDX-License-Identifier: GPL-3.0-or-later
// Empties the clipboard some minutes after the last copy, and as the Mac
// sleeps or its screen locks, each as its setting says. Only what the
// watcher saw last is ever emptied: should the clipboard have changed since
// without the watcher having looked (it is paused, or was just changed), it
// is left alone and tried again later. What clipboard history kept stays.
//
// The watcher says when it sees a copy and when it stops, so this runs only
// while clipboard history does, and after a link was tidied. Nothing copied
// is read here, or logged.
//
// No Electron import: the clock, the settings and the emptying itself are
// passed in, so unit tests can load it.
import type { ClipboardSettings } from '../../../../shared/launcher/clipboard';
import { expiryWait } from '../../../../shared/launcher/clipboard/expiry';
import type { Clock } from '../../scheduler';

export interface ExpiryDeps {
  settings: () => Pick<ClipboardSettings, 'clearAfterMinutes' | 'clearOnLock'>;
  /** Whether the clipboard still holds what the watcher saw last. */
  unchanged: () => boolean;
  /** Empties the clipboard; false if it couldn't be. */
  empty: () => Promise<boolean>;
  /** Called once it was emptied, so the watcher doesn't take that for a
   *  copy. */
  emptied: () => void;
  clock?: Clock;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    return () => clearTimeout(timer);
  },
};

export class ClipboardExpiry {
  private readonly clock: Clock;
  /** When the watcher saw the last copy; null once it was emptied, or the
   *  watcher stopped: there is nothing to empty. */
  private seenAt: number | null = null;
  /** Emptying came due and couldn't be done: it is tried again. */
  private late = false;
  /** Rises with each copy seen and each stop: a try begun before doesn't
   *  count for what came after. */
  private round = 0;
  private callOff: (() => void) | null = null;
  /** The try under way, if any. */
  private trying: Promise<void> | null = null;

  constructor(private readonly deps: ExpiryDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** The watcher saw the clipboard change: the wait starts again. */
  copied(): void {
    this.round += 1;
    this.seenAt = this.clock.now();
    this.late = false;
    this.arm();
  }

  /** The watcher stopped: nothing is waited for, and nothing emptied. */
  stopped(): void {
    this.round += 1;
    this.seenAt = null;
    this.late = false;
    this.arm();
  }

  /** The Mac is going to sleep, or its screen was locked. */
  away(): void {
    if (this.deps.settings().clearOnLock) void this.tryNow();
  }

  /** The Mac woke: a wait stands still while it sleeps, so what came due
   *  meanwhile is done now. */
  woke(): void {
    if (this.late && this.wanted()) void this.tryNow();
    else this.arm();
  }

  /** Its settings changed: the wait is as they say now, counted from the
   *  last copy. Turned off, nothing is left waiting. */
  sync(): void {
    if (!this.wanted()) this.late = false;
    this.arm();
  }

  /** Once the try under way, if any, is done: for tests. */
  async idle(): Promise<void> {
    await this.trying;
  }

  private wanted(): boolean {
    const { clearAfterMinutes, clearOnLock } = this.deps.settings();
    return clearAfterMinutes !== 0 || clearOnLock;
  }

  /** Waits for when it is next due, if it is to be. */
  private arm(): void {
    this.callOff?.();
    this.callOff = null;
    const wait = expiryWait(
      {
        minutes: this.deps.settings().clearAfterMinutes,
        seenAt: this.seenAt,
        late: this.late,
      },
      this.clock.now(),
    );
    if (wait === null) return;
    this.callOff = this.clock.wait(wait, () => {
      this.callOff = null;
      void this.tryNow();
    });
  }

  /** One try at a time: a second asked for meanwhile is the first. */
  private tryNow(): Promise<void> {
    this.trying ??= this.empty()
      // Nothing it does throws; a try is never left unhandled all the same.
      .catch(() => {})
      .finally(() => {
        this.trying = null;
      });
    return this.trying;
  }

  /**
   * Empties the clipboard if it still holds what the watcher saw last.
   * Where it doesn't, or it couldn't be emptied (no screen is there to do
   * it), it is late, and tried again in a minute: a newer copy the watcher
   * then sees starts the wait afresh instead.
   */
  private async empty(): Promise<void> {
    if (this.seenAt === null) return;
    const round = this.round;
    let done = false;
    if (this.deps.unchanged()) {
      try {
        done = await this.deps.empty();
      } catch (error) {
        // Its message, never what was copied.
        console.error(
          '[launcher] Couldn’t empty the clipboard:',
          error instanceof Error ? error.message : 'unknown error',
        );
      }
    }
    // Copied again, or stopped, meanwhile: that wait stands.
    if (round !== this.round) return;
    if (done) {
      this.seenAt = null;
      this.late = false;
      this.deps.emptied();
    } else this.late = true;
    this.arm();
  }
}
