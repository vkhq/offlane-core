// Clipboard history as a whole: on and off with its setting, and its hourly
// sweep of what has been kept too long, as one job on the scheduler however
// often the app starts. No Electron import, so unit tests can load it.
import {
  type ClipboardSettings,
  persistChange,
} from '../../../../shared/launcher/clipboard';
import type { Scheduler } from '../../scheduler';
import type { ClipHistory } from './history';
import type { ClipboardWatcher } from './watcher';

/** The scheduler's job that sweeps it. */
export const SWEEP_JOB = 'clipboard-sweep';

const HOUR = 3_600_000;

export interface ClipboardFeatureDeps {
  history: Pick<
    ClipHistory,
    'open' | 'close' | 'sweep' | 'exists' | 'state' | 'saved' | 'clearSaved'
  >;
  watcher: Pick<
    ClipboardWatcher,
    'start' | 'stop' | 'pause' | 'resume' | 'isRunning' | 'isPaused'
  >;
  scheduler: Pick<Scheduler, 'list' | 'schedule' | 'cancel'>;
  settings: () => ClipboardSettings;
  now?: () => number;
}

export class ClipboardFeature {
  /** Whether it should be watching now: turned on, with the launcher on. */
  private wanted = false;

  constructor(private readonly deps: ClipboardFeatureDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Whether it is on and recording. */
  isOn(): boolean {
    return this.wanted && this.deps.history.state().state === 'open';
  }

  /**
   * Starts or stops watching, as `wanted`. Off, it stops at once and closes
   * the database; on, it opens it first, and doesn't watch if that fails
   * (Settings says why).
   */
  async sync(wanted: boolean): Promise<void> {
    this.wanted = wanted;
    if (!wanted) {
      this.deps.watcher.stop();
      this.deps.history.close();
      return;
    }
    const open = await this.deps.history.open();
    // Turned off while it opened.
    if (!this.wanted) {
      this.deps.history.close();
      return;
    }
    if (open) this.deps.watcher.start();
    else this.deps.watcher.stop();
  }

  /**
   * Copies are to be kept in memory only from now on: those in the database
   * are deleted first, with their pictures, so none is left on disk. If
   * there are any and the person hasn't said they may go, nothing is
   * deleted, and how many there are is answered, to ask with; 0 once none
   * is left. Throws if the database can't be read: what is in it can't be
   * said to be gone. Called while it is stopped.
   */
  async forgetSaved(confirmed: boolean): Promise<number> {
    const saved = await this.deps.history.saved();
    const { persist } = this.deps.settings();
    if (persistChange(persist, 'memory', saved, confirmed) === 'ask') {
      return saved;
    }
    await this.deps.history.clearSaved();
    return 0;
  }

  /** What the menu bar offers. */
  menuState(): 'off' | 'on' | 'paused' {
    if (!this.isOn() || !this.deps.watcher.isRunning()) return 'off';
    return this.deps.watcher.isPaused() ? 'paused' : 'on';
  }

  pause(): void {
    this.deps.watcher.pause();
  }

  resume(): void {
    this.deps.watcher.resume();
  }

  /** Keeps one sweep on the scheduler, an hour off: one that is there
   *  stays, and any more are cancelled. */
  keepSweep(): void {
    const sweeps = this.deps.scheduler
      .list()
      .filter(({ kind }) => kind === SWEEP_JOB);
    if (sweeps.length === 0) {
      this.deps.scheduler.schedule(SWEEP_JOB, this.now() + HOUR);
      return;
    }
    for (const extra of sweeps.slice(1)) this.deps.scheduler.cancel(extra.id);
  }

  /**
   * The sweep came due: what is older than the setting allows goes, also
   * while it is turned off, as long as something is kept. Then the next.
   */
  async sweepDue(): Promise<void> {
    try {
      const { enabled, retentionDays } = this.deps.settings();
      const kept = enabled || (await this.deps.history.exists());
      if (kept && (await this.deps.history.open())) {
        await this.deps.history.sweep(retentionDays);
        // Opened only for this.
        if (!this.wanted) this.deps.history.close();
      }
    } catch (error) {
      console.error('[launcher] The clipboard sweep failed:', error);
    } finally {
      this.keepSweep();
    }
  }
}
