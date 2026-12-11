// SPDX-License-Identifier: GPL-3.0-or-later
// Asking for access to files, as the core does it: the view shown in place
// of the files view until the person answers, what each of its buttons
// does, and the wait for Full Disk Access while they turn it on in System
// Settings. What is decided is in shared/launcher/fileAccess.ts; this keeps
// the state, the timer and the checks. Nothing here reads a folder: until
// the person answers, the only file opened is the one that tells whether
// Full Disk Access is on, and only while they are turning it on.
//
// macOS lets no app turn Full Disk Access on, or ask for it with a prompt of
// its own, so the person flips the switch, and the core checks once a
// second, for three minutes at most, until it is on. The panel is kept open
// meanwhile; once access is there it is brought back in front, the index is
// started, and the launcher is told to show the files view. The panel
// hiding, the core stopping, Not Now and Home Folder Only each end the
// wait. No Electron import: the check, the clock and the screen are passed
// in, so unit tests can load it.
import type { Effect } from '../../shared/launcher/effects';
import {
  CHECK_EVERY_MS,
  type FileAccessAnswer,
  type FileAccessChoice,
  type FileAccessState,
  type FileAccessView,
  type FileAccessEvent,
  FULL_DISK_SETTINGS_URL,
  fileAccessView,
  nextFileAccess,
} from '../../shared/launcher/fileAccess';
import type { Clock } from './scheduler';

export interface FileAccessDeps {
  /** Whether the person has answered: the index has been asked for. */
  answered: () => boolean;
  /** Whether Offlane has Full Disk Access now; null when it can't be
   *  told. */
  check: () => Promise<boolean | null>;
  /** Notes the index as asked for and starts it at once. */
  startIndex: () => Promise<void>;
  /** Asks the screen to do something: within a call it goes back with its
   *  answer, outside one (the wait's timer) it is done at once. */
  effects: (...effects: Effect[]) => void;
  /** Tells the launcher what to show, once the wait ends of itself. */
  tell: (answer: FileAccessAnswer) => void;
  clock?: Clock;
  log?: (message: string, error?: unknown) => void;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export class FileAccess {
  private readonly clock: Clock;
  /** When the wait for Full Disk Access began, while it runs. */
  private since: number | null = null;
  /** Stops the next check. */
  private cancel: (() => void) | null = null;
  /** Each wait's own number: a check that comes back after its wait has
   *  ended, or another has begun, is let go. */
  private round = 0;

  constructor(private readonly deps: FileAccessDeps) {
    this.clock = deps.clock ?? realClock;
  }

  private state(): FileAccessState {
    if (this.deps.answered()) return { kind: 'answered' };
    return this.since === null
      ? { kind: 'unasked' }
      : { kind: 'waiting', since: this.since };
  }

  /** Whether the wait for Full Disk Access is under way, for tests. */
  get waiting(): boolean {
    return this.since !== null;
  }

  /** The view to show in place of the files view, or null once the person
   *  has answered. */
  view(): FileAccessView | null {
    const state = this.state();
    return state.kind === 'answered'
      ? null
      : fileAccessView(state.kind === 'waiting');
  }

  /** One of the view's buttons: what the launcher shows next. */
  async choose(choice: FileAccessChoice): Promise<FileAccessAnswer> {
    const answer = await this.step({
      type: 'choose',
      choice,
      now: this.clock.now(),
    });
    return answer ?? { next: 'back' };
  }

  /** The panel hid: the wait, if any, ends. The view shows again the next
   *  time the files view opens. */
  hidden(): void {
    void this.step({ type: 'hidden' });
  }

  /** The core is stopping. */
  stop(): void {
    this.hidden();
  }

  /** Takes an event, does what it leads to, and gives what the launcher
   *  is to be told. */
  private async step(event: FileAccessEvent): Promise<FileAccessAnswer | null> {
    const { state, tasks, answer } = nextFileAccess(this.state(), event);
    this.since = state.kind === 'waiting' ? state.since : null;
    for (const task of tasks) {
      switch (task) {
        case 'stopWait':
          this.stopWait();
          break;
        case 'openSettings':
          // Kept open while System Settings is in front, so the wait isn't
          // ended by the panel hiding.
          this.deps.effects(
            { kind: 'keepOpen' },
            { kind: 'open', url: FULL_DISK_SETTINGS_URL },
          );
          break;
        case 'startWait':
          this.startWait();
          break;
        case 'startIndex':
          // A failure to start is said by the files view's line and by
          // Settings, as for any start of the index.
          await this.deps
            .startIndex()
            .catch((error) =>
              this.log('[launcher] The file index couldn’t be started:', error),
            );
          break;
        case 'bringBack':
          this.deps.effects({ kind: 'show' });
          break;
      }
    }
    return answer;
  }

  private startWait(): void {
    this.round += 1;
    this.next(this.round);
  }

  private stopWait(): void {
    this.round += 1;
    this.cancel?.();
    this.cancel = null;
  }

  /** The next check of this round, a second from now. */
  private next(round: number): void {
    this.cancel = this.clock.wait(CHECK_EVERY_MS, () => {
      this.cancel = null;
      this.checkNow(round).catch((error) =>
        this.log('[launcher] Full Disk Access couldn’t be checked:', error),
      );
    });
  }

  private async checkNow(round: number): Promise<void> {
    let granted: boolean | null;
    try {
      granted = await this.deps.check();
    } catch {
      granted = null;
    }
    // Ended, or begun again, while it was checked.
    if (round !== this.round) return;
    const answer = await this.step({
      type: 'checked',
      granted,
      now: this.clock.now(),
    });
    if (answer) this.deps.tell(answer);
    if (round === this.round && this.since !== null) this.next(round);
  }

  private log(message: string, error?: unknown): void {
    (this.deps.log ?? ((text, cause) => console.error(text, cause)))(
      message,
      error,
    );
  }
}
