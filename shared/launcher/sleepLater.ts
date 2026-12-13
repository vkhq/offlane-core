// SPDX-License-Identifier: GPL-3.0-or-later
// Sleep Later: "sleep in 30 min", "shut down at 6pm". What a phrase asks for,
// when, what it is called, and whether one that has come due is still to
// be done: one that comes due long after its time (the Mac was asleep, or
// Offlane wasn't running) is not, as a Mac that shuts down the moment it
// is woken would lose the person's work. Each is kept as a job of the
// launcher's scheduler, so it shows under Timers and is cancelled there.
// No Electron, Node or React imports, so the core and the unit tests load
// it.
import { type AwakeClock, untilClock } from './dontSleep';
import { DAY, formatWall, wallTime } from './clock';
import type { PhraseMatch } from './systemPhrases';
import type { Job } from './timers';

/** What is done later. */
export type LaterKind = 'sleep' | 'shut-down';

/** The scheduler's kind of job for each. */
export const LATER_JOBS: Record<LaterKind, string> = {
  sleep: 'sleep-later',
  'shut-down': 'shut-down-later',
};

/** What each is called under Timers. */
export const LATER_NAMES: Readonly<Record<string, string>> = {
  'sleep-later': 'Sleep',
  'shut-down-later': 'Shut Down',
};

/** Whether a job is one of these. */
export const isLaterJob = (kind: string): boolean =>
  Object.hasOwn(LATER_NAMES, kind);

/** The kind a job of the scheduler's is; null for any other job. */
export function laterKindOf(job: Pick<Job, 'kind'>): LaterKind | null {
  if (job.kind === LATER_JOBS.sleep) return 'sleep';
  if (job.kind === LATER_JOBS['shut-down']) return 'shut-down';
  return null;
}

/** Later than this after its time, it isn't done. */
export const LATER_GRACE_MS = 60_000;

/** Whether a job that has come due is still to be done. */
export const stillDue = (job: Pick<Job, 'at'>, now: number): boolean =>
  now - job.at <= LATER_GRACE_MS;

/** What a phrase asks for: which, and when. */
export interface LaterAsk {
  kind: LaterKind;
  /** When, in milliseconds. */
  at: number;
  /** Asked for by a time of day, not a length. */
  byClock: boolean;
}

/** What a phrase asks for; null where it names no time. Shut Down's
 *  phrases name it; the rest are Sleep's. */
export function laterOf(
  match: PhraseMatch,
  clock: AwakeClock,
): LaterAsk | null {
  const kind: LaterKind = /^(?:shut|power|turn)/.test(match.phrase)
    ? 'shut-down'
    : 'sleep';
  const { time, clock: minutes } = match.blanks;
  if (time !== undefined) {
    return { kind, at: clock.now + time, byClock: false };
  }
  if (minutes !== undefined) {
    return { kind, at: clock.now + untilClock(minutes, clock), byClock: true };
  }
  return null;
}

/** "14:30", as the Mac writes it; with the day, where it isn't today. */
export function laterClock(at: number, clock: AwakeClock): string {
  const wall = wallTime(at, clock.timeZone);
  const sameDay =
    Math.floor(wall / DAY) ===
    Math.floor(wallTime(clock.now, clock.timeZone) / DAY);
  return formatWall(wall, clock.locale, {
    ...(!sameDay && { weekday: 'short' }),
    hour: 'numeric',
    minute: '2-digit',
  });
}

const plural = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? '' : 's'}`;

/** "30 Minutes", "1 Hour", "2 Hours 15 Minutes". */
function lengthTitle(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return plural(minutes, 'Minute');
  return rest === 0
    ? plural(hours, 'Hour')
    : `${plural(hours, 'Hour')} ${plural(rest, 'Minute')}`;
}

const VERB: Record<LaterKind, string> = {
  sleep: 'Sleep',
  'shut-down': 'Shut Down',
};

/** The row's title: "Sleep in 30 Minutes", "Shut Down at 18:00". */
export function laterTitle(ask: LaterAsk, clock: AwakeClock): string {
  return ask.byClock
    ? `${VERB[ask.kind]} at ${laterClock(ask.at, clock)}`
    : `${VERB[ask.kind]} in ${lengthTitle(ask.at - clock.now)}`;
}

/** What the second press is asked with, and what is said once it is set. */
export function laterQuestion(ask: LaterAsk, clock: AwakeClock): string {
  const when = laterClock(ask.at, clock);
  return ask.kind === 'sleep'
    ? `Press ↵ again to put the Mac to sleep at ${when}`
    : `Press ↵ again to shut down the Mac at ${when}`;
}

export function laterSet(ask: LaterAsk, clock: AwakeClock): string {
  const when = laterClock(ask.at, clock);
  return ask.kind === 'sleep'
    ? `The Mac will sleep at ${when}. Cancel it in Timers.`
    : `The Mac will shut down at ${when}. Cancel it in Timers.`;
}

/** What is said of one that came due too late to be done. */
export function laterMissed(kind: LaterKind): { title: string; body: string } {
  return {
    title: kind === 'sleep' ? 'Sleep Later Skipped' : 'Shut Down Later Skipped',
    body: `Your Mac wasn’t ${kind === 'sleep' ? 'put to sleep' : 'shut down'}, as it was asleep or Offlane wasn’t running at the time.`,
  };
}
