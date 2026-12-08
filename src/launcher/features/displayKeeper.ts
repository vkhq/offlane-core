// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps the Mac's displays arranged as the person saved them: when the same
// displays come back in another arrangement, as they do after sleep or a
// cable pulled, each is put back where it was. It is on exactly while an
// arrangement is saved, so forgetting it leaves nothing behind. The one
// owner of the arrangement saved and of the watch on the displays. When to
// put them back is decided in shared/launcher/displays.ts; the native part
// does it. Where that isn't loaded nothing is saved or moved. No Electron
// import, so unit tests can load it.
import {
  type DisplayPlace,
  movesToRestore,
  readDisplays,
} from '../../../shared/launcher/displays';
import type { RunDone } from '../../../shared/launcher/types';
import type { LauncherNative } from '../../native/launcher';

/** As long as the displays are let settle: macOS says each one has changed
 *  in turn, several times over, as a display joins or wakes. */
export const DISPLAYS_SETTLE_MS = 2000;

export interface DisplayKeeperDeps {
  native: () => Pick<
    LauncherNative,
    'displays' | 'setDisplayOrigins' | 'watchDisplays'
  > | null;
  /** The arrangement saved, as the launcher's file has it; none if empty. */
  kept: () => readonly DisplayPlace[];
  keep: (displays: DisplayPlace[]) => void;
  /** The tests' hidden mode: the displays are never watched or moved. */
  hidden: boolean;
  /** Waits; what it gives back stops the wait. */
  later?: (fn: () => void, ms: number) => () => void;
}

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

const wait = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export class DisplayKeeper {
  /** Whether it may watch: the launcher is on. */
  private on = false;
  private watching = false;
  /** Stops the wait for the displays to settle. */
  private settling: (() => void) | null = null;
  /** How the displays were left when they were last put back, where that
   *  isn't as saved: they aren't put back from there again. */
  private leftAt: DisplayPlace[] | null = null;

  constructor(private readonly deps: DisplayKeeperDeps) {}

  /** The native part, if it can do all three things. */
  private native() {
    const native = this.deps.native();
    return native?.displays && native.setDisplayOrigins && native.watchDisplays
      ? {
          list: () => readDisplays(native.displays?.()),
          set: (moves: Parameters<typeof native.setDisplayOrigins>[0]) =>
            native.setDisplayOrigins?.(moves) === true,
          watch: (fn: (() => void) | null) => native.watchDisplays?.(fn),
        }
      : null;
  }

  /** Save Display Arrangement: the displays as they are now are the ones
   *  to come back to, from here on. */
  save(): RunDone {
    const native = this.native();
    if (!native) return note('Displays can’t be arranged on this Mac');
    let now: DisplayPlace[] | null;
    try {
      now = native.list();
    } catch (error) {
      console.warn('[launcher] The displays couldn’t be listed:', error);
      now = null;
    }
    if (!now || now.length === 0) return note('The displays couldn’t be read');
    if (now.length < 2) return note('Only one display is connected');
    this.deps.keep(now);
    this.leftAt = null;
    this.sync();
    return note('Display arrangement saved');
  }

  /** Forget Display Arrangement: nothing is kept, watched or put back. */
  forget(): RunDone {
    const had = this.deps.kept().length > 0;
    if (had) this.deps.keep([]);
    this.sync();
    return note(
      had ? 'Display arrangement forgotten' : 'No display arrangement is saved',
    );
  }

  /** The launcher turned on: the displays are watched, if an arrangement
   *  is saved. Displays that changed while nothing watched are put back at
   *  their next change, not now: nobody is to see them jump at login. */
  start(): void {
    this.on = true;
    this.sync();
  }

  /** The launcher turned off, or the core stops: nothing is watched. What
   *  is saved stays for when it is on again. */
  stop(): void {
    this.on = false;
    this.sync();
  }

  /** What is saved was changed by something else (a reset): the watch
   *  follows it. */
  sync(): void {
    const want = this.on && !this.deps.hidden && this.deps.kept().length > 0;
    if (want === this.watching) return;
    const native = this.native();
    if (!want) {
      this.watching = false;
      this.settling?.();
      this.settling = null;
      this.leftAt = null;
      try {
        native?.watch(null);
      } catch (error) {
        console.warn('[launcher] The displays are still watched:', error);
      }
      return;
    }
    if (!native) return;
    try {
      native.watch(() => this.changed());
      this.watching = true;
    } catch (error) {
      console.warn('[launcher] The displays couldn’t be watched:', error);
    }
  }

  /** macOS says the displays changed: looked at once they have settled. */
  private changed(): void {
    if (!this.watching) return;
    this.settling?.();
    this.settling = (this.deps.later ?? wait)(() => {
      this.settling = null;
      this.settled();
    }, DISPLAYS_SETTLE_MS);
  }

  /** The displays have been still a while: they are put back, if they are
   *  those saved and aren't as saved. */
  private settled(): void {
    const native = this.native();
    if (!this.watching || !native) return;
    try {
      const saved = readDisplays(this.deps.kept());
      const now = native.list();
      if (!saved || !now) return;
      const moves = movesToRestore(saved, now, this.leftAt);
      if (!moves) {
        // Where they were left is forgotten once they are anywhere else:
        // as saved, or other displays. A later change is put back afresh.
        if (!movesToRestore(saved, now, null)) this.leftAt = null;
        return;
      }
      // Offlane's own change is told of like any other. Where macOS won't
      // have the arrangement, how it left the displays is remembered, so
      // that they aren't put back from there for ever: first as they are
      // now, in case it does nothing at all.
      this.leftAt = now;
      const after = native.set(moves) ? native.list() : now;
      this.leftAt = after && movesToRestore(saved, after, null) ? after : null;
      if (this.leftAt) {
        console.warn('[launcher] macOS didn’t take the display arrangement');
      }
    } catch (error) {
      console.warn('[launcher] The displays couldn’t be put back:', error);
    }
  }
}
