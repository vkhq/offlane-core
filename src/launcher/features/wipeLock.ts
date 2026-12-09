// SPDX-License-Identifier: GPL-3.0-or-later
// Wipe-Down Lock: the command keeps every key from the apps and macOS for
// two minutes at most, so the keyboard can be wiped clean, while an overlay
// over every display says so with an Unlock button for the mouse. The tap
// does the keeping, and ends it by itself at the time even if the core is
// stuck; this gives it the rule, shows the overlay, and takes both away as
// the time is up, Unlock is clicked, or the launcher stops. What the lock
// is and says is decided in shared/launcher/wipeLock.ts.
//
// macOS is asked for what it is missing only as the person runs the
// command, never before. No Electron import: the monitor, the screen and
// the clock are passed in, so unit tests run it with fakes.
import {
  LOCK_UNLOCK_ID,
  type OverlayView,
} from '../../../shared/launcher/overlay';
import type { RunResult } from '../../../shared/launcher/types';
import {
  WIPE_LOCK_MS,
  WIPE_LOCK_OVERLAY_ID,
  wipeLockOverlay,
} from '../../../shared/launcher/wipeLock';
import type { InputMonitor } from '../../input/monitor';

/** Its name to the input monitor. */
export const WIPE_LOCK_OWNER = 'wipe-lock';

export interface WipeLockDeps {
  monitor: Pick<InputMonitor, 'set' | 'remove' | 'status' | 'ask'>;
  /** Shows an overlay; a press on it calls `onPress`. Whether it could. */
  overlay: (
    view: OverlayView,
    onPress: (itemId: string | null) => void,
  ) => boolean;
  hideOverlay: (id: string) => void;
  /** The time of day, in ms since 1970. */
  now?: () => number;
  /** A timer that doesn't keep the process running. */
  later?: (run: () => void, ms: number) => () => void;
  log?: (message: string) => void;
}

function unrefTimer(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

export class WipeDownLock {
  /** The lock on now: its rule's id, and its timer to stop. */
  private lock: { id: string; cancel: () => void } | null = null;
  /** Each lock's rule has an id of its own, so the tap starts its time
   *  afresh, and never carries an old one's over. */
  private count = 0;

  constructor(private readonly deps: WipeLockDeps) {}

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[wipe-lock] ${message}`);
  }

  /** Whether the keys are locked now. */
  locked(): boolean {
    return this.lock !== null;
  }

  /**
   * Locks the keys for two minutes at most, with the overlay showing.
   * Refused, with nothing locked, where this Mac has no tap, where macOS
   * doesn't yet allow it (it is asked, the first time), or where the
   * overlay can't be shown, since then the mouse couldn't unlock it. Run
   * again while locked, it changes nothing.
   */
  start(): RunResult {
    if (this.lock) return { kind: 'done', hide: true };
    const { monitor } = this.deps;
    const status = monitor.status();
    if (!status.available) {
      throw new Error('The keyboard can’t be locked on this Mac.');
    }
    const missing = (['listen', 'post'] as const).filter(
      (what) => !status.access[what],
    );
    if (missing.length > 0) {
      for (const what of missing) monitor.ask(what);
      throw new Error(
        'Offlane needs Input Monitoring and Accessibility to lock the keyboard. Allow both in System Settings, then try again.',
      );
    }
    const id = String(++this.count);
    const now = (this.deps.now ?? Date.now)();
    const shown = this.deps.overlay(
      wipeLockOverlay(now + WIPE_LOCK_MS, WIPE_LOCK_MS),
      (itemId) => {
        if (itemId === LOCK_UNLOCK_ID && this.lock?.id === id) this.unlock();
      },
    );
    if (!shown) throw new Error('The lock screen couldn’t be shown.');
    const given = monitor.set(WIPE_LOCK_OWNER, {
      rules: { lock: { id, ms: WIPE_LOCK_MS } },
      // The tap keeps the keys by itself; nothing comes back.
      match: () => {},
    });
    if (!given.ok || !monitor.status().running) {
      if (!given.ok) this.log(`The lock was refused: ${given.error}`);
      monitor.remove(WIPE_LOCK_OWNER);
      this.deps.hideOverlay(WIPE_LOCK_OVERLAY_ID);
      throw new Error('The keyboard couldn’t be locked.');
    }
    const later = this.deps.later ?? unrefTimer;
    const cancel = later(() => {
      if (this.lock?.id === id) this.unlock();
    }, WIPE_LOCK_MS);
    this.lock = { id, cancel };
    return { kind: 'done', hide: true };
  }

  /** Gives the keys back and takes the overlay away; nothing if the keys
   *  aren't locked. */
  unlock(): void {
    const was = this.lock;
    this.lock = null;
    if (!was) return;
    was.cancel();
    this.deps.monitor.remove(WIPE_LOCK_OWNER);
    this.deps.hideOverlay(WIPE_LOCK_OVERLAY_ID);
  }

  /** The launcher stopped: the keys are given back at once. */
  stop(): void {
    this.unlock();
  }
}
