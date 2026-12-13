// SPDX-License-Identifier: GPL-3.0-or-later
// The one owner of what Top's Slow Down and Pause hold: which processes are
// paused or slowed, kept on disk before a process is paused, so that a
// crash can never leave an app frozen: whatever is kept is let go when the
// core next starts, and when it quits. A process is only ever touched if
// it is the same one that was held, by its number, start and name, never a
// later one macOS gave the same number. Sending a signal and running
// `taskpolicy` are passed in with no default, so a test never touches a
// process it didn't start. No Electron import, so unit tests load it.
import {
  afterMove,
  type HeldProcess,
  type HoldMove,
  pausedWith,
} from '../../../shared/system/holds';
import { sameProcess } from '../../../shared/system/endProcess';
import type { ProcessInfo } from '../../../shared/system/processes';
import type { Processes } from '../../system/processes';

/** The signals a hold sends. */
export type HoldSignal = 'SIGSTOP' | 'SIGCONT';

export interface HoldsDeps {
  /** Sends a process a signal; false where there is no such process. No
   *  default: a test must give a fake. */
  signal: (pid: number, signal: HoldSignal) => boolean;
  /** Slows a process down, or lets it run at full speed again; whether it
   *  went through. No default. */
  slow: (pid: number, on: boolean) => Promise<boolean>;
  /** Every process, to tell a held one from a later one. */
  processes: Pick<Processes, 'list'>;
  /** What is held, kept on disk. */
  kept: {
    get: () => readonly HeldProcess[];
    set: (held: HeldProcess[]) => void;
  };
}

/** Sends a process a stop or continue signal, as `kill` does. */
export function sendHoldSignal(pid: number, signal: HoldSignal): boolean {
  try {
    return process.kill(pid, signal);
  } catch {
    return false;
  }
}

export class Holds {
  constructor(private readonly deps: HoldsDeps) {}

  /** Everything held, as kept. */
  held(): readonly HeldProcess[] {
    return this.deps.kept.get();
  }

  /**
   * Makes a move to some processes, each read just before: a pause is kept
   * on disk before anything is sent, so a crash leaves it to be let go.
   * How many it reached.
   */
  async apply(
    targets: readonly ProcessInfo[],
    move: HoldMove,
  ): Promise<number> {
    if (targets.length === 0) return 0;
    if (move === 'pause') {
      this.deps.kept.set(afterMove(this.deps.kept.get(), targets, move));
    }
    const reached: ProcessInfo[] = [];
    for (const one of targets) {
      let done = false;
      try {
        done =
          move === 'pause' || move === 'resume'
            ? this.deps.signal(
                one.pid,
                move === 'pause' ? 'SIGSTOP' : 'SIGCONT',
              )
            : await this.deps.slow(one.pid, move === 'slow');
      } catch (error) {
        console.error('[launcher] A process couldn’t be held:', error);
      }
      if (done) reached.push(one);
    }
    const missed = targets.filter((one) => !reached.includes(one));
    let held = afterMove(this.deps.kept.get(), reached, move);
    // A pause that didn't reach a process leaves nothing kept for it.
    if (move === 'pause' && missed.length > 0) {
      held = afterMove(held, missed, 'resume');
    }
    this.deps.kept.set(held);
    return reached.length;
  }

  /**
   * Wakes a process that is about to be ended, and the rest of its app: a
   * frozen one is never told it was asked to quit, and can't save its work.
   */
  wake(pid: number): void {
    const paused = pausedWith(this.deps.kept.get(), pid);
    if (paused.length === 0) return;
    for (const one of paused) {
      try {
        this.deps.signal(one.pid, 'SIGCONT');
      } catch (error) {
        console.error('[launcher] A held process couldn’t be woken:', error);
      }
    }
    this.deps.kept.set(afterMove(this.deps.kept.get(), paused, 'resume'));
  }

  /**
   * Lets go of everything held: each process still the one that was held
   * is resumed and given full speed again, and nothing is kept after. If
   * the processes can't be read, all is kept for next time.
   */
  async letGoAll(): Promise<void> {
    const held = [...this.deps.kept.get()];
    if (held.length === 0) return;
    let all: ProcessInfo[];
    try {
      all = await this.deps.processes.list({ scripts: false });
    } catch (error) {
      console.error('[launcher] Held processes couldn’t be read:', error);
      return;
    }
    for (const one of held) {
      if (!all.some((process) => sameProcess(one, process))) continue;
      try {
        if (one.paused) this.deps.signal(one.pid, 'SIGCONT');
        if (one.slowed) await this.deps.slow(one.pid, false);
      } catch (error) {
        console.error('[launcher] A held process couldn’t be let go:', error);
      }
    }
    // Only what was let go here is forgotten: a hold made meanwhile stays.
    this.deps.kept.set(
      this.deps.kept
        .get()
        .filter((one) => !held.some((done) => sameProcess(done, one))),
    );
  }

  /**
   * For a core that is quitting and may not wait: every process kept as
   * paused is sent a continue at once, before the slower let-go above
   * checks each one, slows nothing down any more and forgets them. A
   * continue does nothing to a process that isn't stopped, so the only
   * other it could reach is one given the same number and stopped by its
   * own terminal meanwhile; if the core ends first, what is kept is let go
   * when it next starts.
   */
  letGoNow(): void {
    for (const one of this.deps.kept.get()) {
      if (!one.paused) continue;
      try {
        this.deps.signal(one.pid, 'SIGCONT');
      } catch (error) {
        console.error('[launcher] A held process couldn’t be let go:', error);
      }
    }
    this.letGoAll().catch((error: unknown) =>
      console.error('[launcher] Held processes couldn’t be let go:', error),
    );
  }
}
