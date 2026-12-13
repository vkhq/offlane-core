// Timers and the Pomodoro, on the scheduler. No Electron import: what tells
// the person is passed in, so unit tests can load it.
import { formatWall, wallTime } from '../../../shared/launcher/clock';
import {
  type Job,
  MAX_TIMER,
  MINUTE,
  POMODORO_BREAK,
  POMODORO_FOCUS,
  readTimer,
  timerItemId,
  timerLength,
  timerName,
  type TimerRequest,
  writeLeft,
  writeLength,
} from '../../../shared/launcher/timers';
import { isLaterJob, LATER_NAMES } from '../../../shared/launcher/sleepLater';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { FormResult, ViewSection } from '../../../shared/launcher/views';
import type { Scheduler } from '../scheduler';
import type { Views } from '../views';

/** The most at once. */
export const MAX_TIMERS = 20;

/** Later than this, when it ended is said: the Mac was asleep, or Offlane
 *  wasn't running. */
const LATE_MS = MINUTE;

const KINDS = ['timer', 'pomodoro-focus', 'pomodoro-break'] as const;
type Kind = (typeof KINDS)[number];

const isKind = (kind: string): kind is Kind =>
  (KINDS as readonly string[]).includes(kind);

/** Whether a job is listed under Timers: a timer, a Pomodoro, or Sleep
 *  Later's, which is cancelled here but done by its own feature. */
const isListed = (kind: string) => isKind(kind) || isLaterJob(kind);

export interface TimersDeps {
  scheduler: Scheduler;
  views: Views;
  hidePanel: () => Promise<void>;
  /** Whether the time left can be seen, in the menu bar. */
  seen: () => boolean;
  tell: (title: string, body: string) => void;
  locale: () => string;
  now?: () => number;
}

/** One that is running. */
export interface RunningTimer {
  id: string;
  name: string;
  at: number;
}

export class Timers {
  constructor(private readonly deps: TimersDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Those running, the next to end first. */
  list(): RunningTimer[] {
    return this.deps.scheduler
      .list()
      .filter(({ kind }) => isListed(kind))
      .map((job) => ({ id: job.id, name: nameOf(job), at: job.at }));
  }

  has(itemId: string): boolean {
    return this.list().some(({ id }) => timerItemId(id) === itemId);
  }

  /** "15:42", as the Mac writes it. */
  endsAt({ at }: Pick<RunningTimer, 'at'>): string {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return formatWall(wallTime(at, timeZone), this.deps.locale(), {
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  /** Starts what was typed, which is read again here. */
  async startTyped(query: string): Promise<RunResult> {
    const asked = readTimer(query, this.deps.locale());
    if (!asked) throw new Error('Say how long, such as “timer 25m”');
    return this.start(asked);
  }

  async pomodoro(): Promise<RunResult> {
    const running = this.deps.scheduler
      .list()
      .some(({ kind }) => kind.startsWith('pomodoro-'));
    if (running) {
      return { kind: 'done', hide: false, toast: 'A Pomodoro is running' };
    }
    this.checkRoom();
    this.deps.scheduler.schedule('pomodoro-focus', this.now() + POMODORO_FOCUS);
    return this.begun(POMODORO_FOCUS);
  }

  private async start({ duration, name }: TimerRequest): Promise<RunResult> {
    this.checkRoom();
    this.deps.scheduler.schedule('timer', this.now() + duration, {
      name,
      duration,
    });
    return this.begun(duration);
  }

  private checkRoom(): void {
    if (this.list().length >= MAX_TIMERS) {
      throw new Error(`There can be ${MAX_TIMERS} timers at most`);
    }
  }

  /** Out of the way, if the menu bar shows that it runs. */
  private async begun(duration: number): Promise<RunResult> {
    if (!this.deps.seen()) {
      const toast = `Timer set for ${writeLength(duration)}`;
      return { kind: 'done', hide: false, toast };
    }
    await this.deps.hidePanel();
    return { kind: 'done', hide: true };
  }

  /** Cancels one; false if it has ended meanwhile. */
  cancel(id: string): boolean {
    return this.list().some((timer) => timer.id === id)
      ? this.deps.scheduler.cancel(id)
      : false;
  }

  /** The same, from its row. */
  cancelItem(itemId: string): RunResult {
    const timer = this.list().find(({ id }) => timerItemId(id) === itemId);
    if (!timer || !this.cancel(timer.id)) {
      throw new Error('That timer has ended');
    }
    this.refresh();
    return { kind: 'done', hide: false, toast: `${timer.name} cancelled` };
  }

  /** One has come to its end. */
  ended(job: Job): void {
    if (!isKind(job.kind)) return;
    const late = this.now() - job.at;
    const when = late > LATE_MS ? `It ended at ${this.endsAt(job)}.` : null;
    switch (job.kind) {
      case 'timer': {
        const { duration } = job.payload;
        this.deps.tell(
          nameOf(job),
          when ??
            (typeof duration === 'number'
              ? `${writeLength(duration)} is up.`
              : 'Time is up.'),
        );
        return;
      }
      case 'pomodoro-focus': {
        const ends = job.at + POMODORO_BREAK;
        // Slept through, the break too.
        if (ends > this.now()) {
          this.deps.scheduler.schedule('pomodoro-break', ends);
        }
        this.deps.tell(
          'Pomodoro',
          when ??
            `${writeLength(POMODORO_FOCUS)} is up. Take a ${writeLength(POMODORO_BREAK)} break.`,
        );
        return;
      }
      case 'pomodoro-break':
        this.deps.tell('Pomodoro', when ?? 'The break is over.');
    }
  }

  // ---- In the panel

  form(): RunResult {
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: 'Start Timer',
        submit: 'Start Timer',
        untitled: true,
        fields: [
          {
            id: 'duration',
            kind: 'text',
            label: 'Duration',
            value: '',
            placeholder: '25m',
            required: true,
            hint: 'Such as 25m, 1h 30m, 90s or 1:30. A number alone is minutes.',
          },
          {
            id: 'name',
            kind: 'text',
            label: 'Name',
            value: '',
            placeholder: 'Tea',
          },
        ],
      },
      async (values): Promise<FormResult> => {
        const duration = timerLength(
          String(values.duration),
          this.deps.locale(),
        );
        if (!duration) {
          const errors = {
            duration: `Use something like 25m, up to ${writeLength(MAX_TIMER)}`,
          };
          return { kind: 'errors', errors };
        }
        const name = timerName(String(values.name));
        const result = await this.start({ duration, name });
        return result.kind === 'done' && !result.hide
          ? { ...result, pop: true }
          : result;
      },
    );
  }

  /** The view open now, while there is one. */
  private viewId: string | null = null;

  /** Those running, counting down while they can be seen. */
  view(): RunResult {
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'Timers',
      sections: this.sections(),
    });
    this.viewId = pushed.viewId;
    const timer = setInterval(() => {
      if (this.viewId !== pushed.viewId || !this.refresh()) {
        clearInterval(timer);
      }
    }, 1000);
    timer.unref();
    return pushed;
  }

  private refresh(): boolean {
    if (this.viewId === null) return false;
    const payload = this.sections();
    return this.deps.views.patch(this.viewId, { op: 'set-items', payload });
  }

  private sections(): ViewSection[] {
    return [
      {
        title: 'Running',
        items: this.list().map(
          (timer): LauncherItem => ({
            id: timerItemId(timer.id),
            source: 'timer',
            title: timer.name,
            subtitle: `${writeLeft(timer.at - this.now())} left, ends at ${this.endsAt(timer)}`,
            actions: ['cancel-timer'],
          }),
        ),
      },
    ];
  }
}

function nameOf({ kind, payload }: Job): string {
  if (isLaterJob(kind)) return LATER_NAMES[kind];
  if (kind === 'pomodoro-focus') return 'Pomodoro';
  if (kind === 'pomodoro-break') return 'Pomodoro Break';
  const name = typeof payload.name === 'string' ? timerName(payload.name) : '';
  return name || 'Timer';
}
