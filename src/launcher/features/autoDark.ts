// SPDX-License-Identifier: GPL-3.0-or-later
// Dark mode that follows the sun: dark at sunset, light at sunrise, where
// the Mac's time zone says it is. It is on exactly while the scheduler
// keeps a job for the next change, so that job is all there is to it: it
// outlives a restart with the other jobs, a reset forgets it with them,
// and turning it off leaves nothing behind. No Electron import: the time
// zone and what sets dark mode are passed in.
import { sunNow, placeOf } from '../../../shared/launcher/sun';
import type { Job } from '../../../shared/launcher/timers';
import type { Scheduler } from '../scheduler';

/** The scheduler's job for the next sunrise or sunset. */
export const AUTO_DARK_JOB = 'auto-dark';

const DAY = 86_400_000;

export interface AutoDarkDeps {
  scheduler: Pick<Scheduler, 'schedule' | 'cancel' | 'list'>;
  /** The Mac's time zone, as it is now ("Europe/London"). */
  timeZone: () => string;
  /** Sets dark mode; 'refused' if macOS won't let Offlane. */
  setDark: (dark: boolean) => Promise<'ok' | 'refused'>;
  now?: () => number;
}

/** What turning it on did: how it is now, and when that changes (null
 *  where the sun stays up or down for days). */
export type AutoDarkOn =
  | { dark: boolean; next: number | null }
  /** The time zone names no place. */
  | 'nowhere'
  | 'refused';

export class AutoDark {
  constructor(private readonly deps: AutoDarkDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  isOn(): boolean {
    return this.jobs().length > 0;
  }

  private jobs(): Job[] {
    return this.deps.scheduler
      .list()
      .filter(({ kind }) => kind === AUTO_DARK_JOB);
  }

  /** Sets dark mode as the sun has it now, and waits for the next change.
   *  Nothing is kept if it can't be done. */
  async turnOn(): Promise<AutoDarkOn> {
    const place = placeOf(this.deps.timeZone());
    if (!place) return 'nowhere';
    const { dark, next } = sunNow(this.now(), place);
    if ((await this.deps.setDark(dark)) === 'refused') return 'refused';
    this.turnOff();
    this.wait(next);
    return { dark, next };
  }

  /** Waits no more. Dark mode stays as it is. */
  turnOff(): void {
    for (const { id } of this.jobs()) this.deps.scheduler.cancel(id);
  }

  /** The sun has risen or set, or it is time to look again. True if the
   *  job was this feature's. */
  due(job: Job): boolean {
    if (job.kind !== AUTO_DARK_JOB) return false;
    // One that came due twice over (kept twice by a crash) is one.
    this.turnOff();
    // The time zone is read again: the Mac may have travelled.
    const place = placeOf(this.deps.timeZone());
    const sun = place && sunNow(this.now(), place);
    // First, so that it stays on whatever becomes of setting it.
    this.wait(sun?.next ?? null);
    if (sun) {
      this.deps.setDark(sun.dark).then(
        (result) => {
          if (result === 'refused') {
            console.error(
              '[launcher] macOS won’t let dark mode be set at sunrise and sunset',
            );
          }
        },
        (error) => console.error('[launcher] Setting dark mode failed:', error),
      );
    }
    return true;
  }

  /** Until the next change; or a day, where none is in sight. */
  private wait(next: number | null): void {
    this.deps.scheduler.schedule(AUTO_DARK_JOB, next ?? this.now() + DAY);
  }
}
