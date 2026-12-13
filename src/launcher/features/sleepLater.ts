// SPDX-License-Identifier: GPL-3.0-or-later
// Sleep Later: puts the Mac to sleep, or shuts it down, at a time asked for
// in a phrase. It is set only by a press in the panel, asked twice, and
// kept as a job of the launcher's scheduler, so it shows under Timers and
// is cancelled there; a second one takes the place of the first. When it
// comes due it is done only if it is on time: one that comes due long
// after (the Mac was asleep, or Offlane wasn't running) is skipped, and
// the person is told. What sleeps or shuts down the Mac is passed in, with
// no default, so a test can never do either. What each phrase asks for is
// decided in shared/launcher/sleepLater.ts. No Electron import, so unit
// tests load it.
import { Confirm } from '../../../shared/launcher/confirm';
import type { AwakeClock } from '../../../shared/launcher/dontSleep';
import {
  isLaterJob,
  LATER_JOBS,
  type LaterAsk,
  laterClock,
  laterKindOf,
  laterMissed,
  laterOf,
  laterQuestion,
  laterSet,
  laterTitle,
  stillDue,
} from '../../../shared/launcher/sleepLater';
import type { PhraseMatch } from '../../../shared/launcher/systemPhrases';
import type { Job } from '../../../shared/launcher/timers';
import type { RunDone } from '../../../shared/launcher/types';
import { type EndFrom, mayEndFrom } from '../../../shared/system/endProcess';
import type { Scheduler } from '../scheduler';

export interface SleepLaterDeps {
  scheduler: Pick<Scheduler, 'schedule' | 'cancel' | 'list'>;
  /** Puts the Mac to sleep now. Required, with no default. */
  sleepNow: () => Promise<void>;
  /** Shuts the Mac down now. Required, with no default. */
  shutDownNow: () => void;
  tell: (title: string, body: string) => void;
  now: () => number;
  timeZone: () => string;
  locale: () => string;
  confirm?: Confirm;
}

/** Said where it was asked for anywhere but the panel. */
export const LATER_BY_HAND = 'Sleep Later can only be set from the launcher';

export class SleepLater {
  private readonly confirm: Confirm;

  constructor(private readonly deps: SleepLaterDeps) {
    this.confirm = deps.confirm ?? new Confirm(deps.now);
  }

  private clock(): AwakeClock {
    return {
      now: this.deps.now(),
      timeZone: this.deps.timeZone(),
      locale: this.deps.locale(),
    };
  }

  /** What a phrase asks for now; null where it names no time. */
  ask(match: PhraseMatch): LaterAsk | null {
    return laterOf(match, this.clock());
  }

  /** The one set, if any: the soonest. */
  set(): Job | null {
    return (
      this.deps.scheduler.list().find(({ kind }) => isLaterJob(kind)) ?? null
    );
  }

  /** The row's words for what a phrase asks for. */
  row(ask: LaterAsk): { title: string; subtitle: string } {
    const clock = this.clock();
    const set = this.set();
    return {
      title: laterTitle(ask, clock),
      subtitle: set
        ? `In place of the one set for ${laterClock(set.at, clock)}`
        : `At ${laterClock(ask.at, clock)}. Cancel it in Timers.`,
    };
  }

  /** A press of its row: the first asks, the second sets it, in place of
   *  any set before. Only a press in the panel. */
  press(match: PhraseMatch, from: EndFrom | undefined): RunDone {
    if (!mayEndFrom(from)) return note(LATER_BY_HAND);
    const clock = this.clock();
    const ask = laterOf(match, clock);
    if (!ask) throw new Error('Say when');
    // The same phrase again, not the same moment: the time moves on.
    const key = `${ask.kind}:${match.phrase}:${JSON.stringify(match.blanks)}`;
    if (!this.confirm.again(key)) {
      this.confirm.note(key);
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: laterQuestion(ask, clock),
      };
    }
    for (const job of this.deps.scheduler.list()) {
      if (isLaterJob(job.kind)) this.deps.scheduler.cancel(job.id);
    }
    this.deps.scheduler.schedule(LATER_JOBS[ask.kind], ask.at);
    return { ...note(laterSet(ask, clock)), slow: true };
  }

  /** A job has come due: true if it was one of these. */
  due(job: Job): boolean {
    const kind = laterKindOf(job);
    if (kind === null) return false;
    if (!stillDue(job, this.deps.now())) {
      const { title, body } = laterMissed(kind);
      this.deps.tell(title, body);
      return true;
    }
    if (kind === 'shut-down') {
      this.deps.shutDownNow();
    } else {
      this.deps.sleepNow().catch((error: unknown) => {
        console.error('[launcher] The Mac couldn’t be put to sleep:', error);
      });
    }
    return true;
  }
}

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });
