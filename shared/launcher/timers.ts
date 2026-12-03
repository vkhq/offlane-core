// Timers: reading "timer 25m", and how one is shown. No Electron, Node or
// React imports, so main, the launcher page and the unit tests all load it.
import { durationOf } from './calc/time';
import type { LauncherItem } from './types';

/** Something to do at a time, as launcher.json keeps it. */
export interface Job {
  id: string;
  /** When (ms). */
  at: number;
  kind: string;
  payload: Record<string, string | number | boolean>;
}

/** The most kept. */
export const MAX_JOBS = 100;

/** What was read from disk, made safe to use. */
export function readJobs(value: unknown): Job[] {
  if (!Array.isArray(value)) return [];
  const jobs: Job[] = [];
  const seen = new Set<string>();
  for (const entry of value as unknown[]) {
    if (jobs.length >= MAX_JOBS) break;
    if (!entry || typeof entry !== 'object') continue;
    const { id, at, kind, payload } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || seen.has(id)) {
      continue;
    }
    if (!Number.isSafeInteger(at) || (at as number) < 0) continue;
    if (typeof kind !== 'string' || !/^[a-z-]{1,32}$/.test(kind)) continue;
    const given =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? Object.entries(payload as Record<string, unknown>).filter(
            (pair): pair is [string, string | number | boolean] =>
              ['string', 'number', 'boolean'].includes(typeof pair[1]) &&
              String(pair[1]).length <= 1000,
          )
        : [];
    seen.add(id);
    jobs.push({
      id,
      at: at as number,
      kind,
      payload: Object.fromEntries(given),
    });
  }
  return jobs;
}

export const SECOND = 1000;
export const MINUTE = 60_000;
const HOUR = 3_600_000;

/** The shortest and the longest timer. */
export const MIN_TIMER = SECOND;
export const MAX_TIMER = 24 * HOUR;

/** The longest name. */
export const MAX_NAME = 60;

export const POMODORO_FOCUS = 25 * MINUTE;
export const POMODORO_BREAK = 5 * MINUTE;

/** The row that starts the timer typed. */
export const NEW_TIMER_ID = 'timer:new';

export const timerItemId = (id: string) => `timer:${id}`;

/** What was asked for: how long (ms), and what it is called, if anything. */
export interface TimerRequest {
  duration: number;
  name: string;
}

/** A length a timer may have; a bare number is minutes. */
export function timerLength(text: string, locale?: string): number | null {
  const ms = durationOf(text, locale);
  return ms !== null && ms >= MIN_TIMER && ms <= MAX_TIMER ? ms : null;
}

export const timerName = (text: string) =>
  text.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);

/** "timer 25m", "timer 10 min tea", "set a timer for 1h 30m", "5 minute
 *  timer"; null for anything else. */
export function readTimer(text: string, locale?: string): TimerRequest | null {
  const query = text.trim().replace(/\s+/g, ' ');
  if (query.length > 200) return null;
  const before = /^(.+?)[ -]timer(?: (?:for )?(.+))?$/i.exec(
    query
      .replace(/^(?:set|start) (?:an? )?(?=\d)/i, '')
      .replace(/^(\d+)-(?=[a-z])/i, '$1 '),
  );
  const duration = before && timerLength(before[1], locale);
  if (before && duration) {
    return { duration, name: timerName(before[2] ?? '') };
  }
  const after = /^(?:(?:set|start) )?(?:an? )?timer (?:for |of )?(.+)$/i.exec(
    query,
  );
  if (!after) return null;
  // As much of it as is a length; the rest is the name.
  const words = after[1].split(' ');
  for (let count = words.length; count > 0; count -= 1) {
    const length = timerLength(words.slice(0, count).join(' '), locale);
    if (length) {
      const name = words.slice(count).join(' ').replace(/^for /i, '');
      // "2 days" isn't two minutes of something called days.
      if (LONGER.test(name)) return null;
      return { duration: length, name: timerName(name) };
    }
  }
  return null;
}

/** What is longer than a timer may be. */
const LONGER =
  /^(?:d|days?|w|wks?|weeks?|fortnights?|months?|y|yrs?|years?)\b/i;

const parts = (ms: number) => {
  const seconds = Math.round(ms / SECOND);
  return [
    Math.floor(seconds / 3600),
    Math.floor(seconds / 60) % 60,
    seconds % 60,
  ];
};

/** "25 min", "1 h 30 min", "90 s" as "1 min 30 s". */
export function writeLength(ms: number): string {
  const [hours, minutes, seconds] = parts(ms);
  return [
    hours && `${hours} h`,
    minutes && `${minutes} min`,
    seconds && `${seconds} s`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** What is left, as a clock shows it: "24:59", "1:05:00". */
export function writeLeft(ms: number): string {
  // A part of a second counts as one: 0:00 is when it ends.
  const [hours, minutes, seconds] = parts(
    Math.max(0, Math.ceil(ms / SECOND)) * SECOND,
  );
  const two = (value: number) => String(value).padStart(2, '0');
  return hours > 0
    ? `${hours}:${two(minutes)}:${two(seconds)}`
    : `${minutes}:${two(seconds)}`;
}

/** The row that starts it. */
export const newTimerItem = ({
  duration,
  name,
}: TimerRequest): LauncherItem => ({
  id: NEW_TIMER_ID,
  source: 'new-timer',
  title: `Start Timer for ${writeLength(duration)}`,
  ...(name && { subtitle: name }),
  actions: ['start-timer'],
});
