// SPDX-License-Identifier: GPL-3.0-or-later
// Today: the day's events, the reminders due today or late, the free time
// left, the focus kept, and in the evening a few lines on what got done.
// Apple's Calendar and Reminders keep the events and reminders; Offlane
// reads them through the Mac helper each time and keeps nothing of them.
// Work Sessions keeps how focus time was spent, as it already does.
//
// Neither Calendar nor Reminders is asked for by itself: Today says which
// can't be read, and each is asked for only as the person picks the row
// that asks. A reminder can be ticked off, ticked back on (only one ticked
// off here), moved to tomorrow, or focused on, which starts a Work Session
// with its name, until the next event or for half an hour. Only reminders
// Today listed can be changed, so a caller can't reach any other by its
// id.
//
// Every rule is pure, in shared/agenda/today.ts. No Electron import: the
// Agenda, the helper, Work Sessions and the clock are passed in, so tests
// run it with fakes.
import {
  type FocusSpent,
  FOCUS_MS,
  focusLength,
  freeGaps,
  type FreeGap,
  gapUnderWay,
  eveningLines,
  isEvening,
  todayEvents,
  todayReminders,
  type TodayReminder,
  todayWindow,
  tomorrowDue,
} from '../../shared/agenda/today';
import type {
  ReminderAccess,
  RemindersAccess,
} from '../../shared/agenda/reminders';
import type { AgendaAccess, AgendaEvent } from '../../shared/agenda/types';
import type {
  HelperRequests,
  HelperResults,
} from '../../shared/helper/protocol';
import { HelperError, type HelperRun } from '../helper/run';
import type { Agenda } from './agenda';

/** What Today asks of the Mac helper for reminders. */
export interface TodayHelper {
  access(ask: boolean, signal?: AbortSignal): Promise<ReminderAccess>;
  day(
    request: HelperRequests['reminder-day'],
    signal?: AbortSignal,
  ): Promise<HelperResults['reminder-day']>;
  done(
    request: HelperRequests['reminder-done'],
    signal?: AbortSignal,
  ): Promise<HelperResults['reminder-done']>;
  move(
    request: HelperRequests['reminder-move'],
    signal?: AbortSignal,
  ): Promise<HelperResults['reminder-move']>;
}

/** The helper's reminder commands for Today, through `run`. */
export function helperToday(run: HelperRun): TodayHelper {
  return {
    access: async (ask, signal) =>
      (await run('reminder-access', { ask }, { signal })).access,
    day: (request, signal) => run('reminder-day', request, { signal }),
    done: (request, signal) => run('reminder-done', request, { signal }),
    move: (request, signal) => run('reminder-move', request, { signal }),
  };
}

/** What Today needs of Work Sessions. */
export interface TodaySessions {
  /** The session under way: its goal and when it ends. */
  running(): { goal: string; endsAt: number } | null;
  /** The sessions that ended from `since` on: their goals and the time
   *  kept on each. */
  spentSince(since: number): FocusSpent[];
  /** Starts a session; throws, in words, where one runs. Says what was
   *  started. */
  begin(goal: string, length: number): string;
}

/** Why Today couldn't do what it was asked, in words for the person. */
export const TODAY_WORDS = {
  'not-listed': 'That reminder isn’t listed in Today now.',
  'not-allowed': "Offlane isn't allowed to use your reminders.",
  unavailable: "Reminders can't be used on this Mac.",
  gone: 'That reminder is no longer in Reminders.',
  failed: "The reminder couldn't be changed.",
  'no-gap': 'That free time isn’t now.',
  'no-sessions': "Work sessions can't be started now.",
} as const;

export type TodayReason = keyof typeof TODAY_WORDS;

export class TodayError extends Error {
  constructor(readonly reason: TodayReason) {
    super(TODAY_WORDS[reason]);
    this.name = 'TodayError';
  }
}

/** The day, as a face is given it. */
export interface TodayDay {
  /** Today where the Mac is, as `YYYY-MM-DD`. */
  day: string;
  calendar: AgendaAccess;
  reminders: RemindersAccess;
  events: AgendaEvent[];
  next: AgendaEvent | null;
  /** Due today or late, the late first. */
  due: TodayReminder[];
  /** Free time of half an hour or more left today. */
  gaps: FreeGap[];
  focus: {
    running: { goal: string; endsAt: number } | null;
    spent: FocusSpent[];
  };
  /** In the evening, a few lines on what got done; null before. */
  evening: string[] | null;
  /** There were more reminders than one answer holds. */
  truncated: boolean;
}

export interface TodayDeps {
  agenda: Pick<Agenda, 'week'>;
  /** The helper; null where there is none, as off a Mac or in the tests'
   *  hidden mode. */
  helper: () => TodayHelper | null;
  /** Work Sessions; null while the launcher isn't there. */
  sessions: () => TodaySessions | null;
  now?: () => number;
  timeZone?: () => string;
  log?: (message: string) => void;
}

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const isCancelled = (error: unknown) =>
  error instanceof HelperError && error.code === 'cancelled';

/** An error for the log: its code and name, never a reminder's words. */
function describe(error: unknown): string {
  if (error instanceof HelperError) return `helper ${error.code}`;
  return error instanceof Error ? error.name : 'unknown';
}

export class Today {
  /** The reminders the last read listed, by id. */
  private listed = new Map<string, TodayReminder>();
  /** Those ticked off here, which may be ticked back on. */
  private readonly ticked = new Set<string>();
  /** The events of the last read, for focus lengths. */
  private events: AgendaEvent[] = [];

  constructor(private readonly deps: TodayDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private zone(): string {
    return (this.deps.timeZone ?? localZone)();
  }

  /** The day as it is now. Reads Calendar and Reminders; asks neither. */
  async day(signal?: AbortSignal): Promise<TodayDay> {
    const now = this.now();
    const zone = this.zone();
    const window = todayWindow(now, zone);
    const [week, read] = await Promise.all([
      this.deps.agenda.week(signal),
      this.readReminders(window, signal),
    ]);
    const events = todayEvents(week.events, now, zone);
    const due = todayReminders(read.due, now, zone);
    this.events = events;
    this.listed = new Map(due.map((reminder) => [reminder.id, reminder]));
    const sessions = this.deps.sessions();
    const spent = sessions?.spentSince(window.from) ?? [];
    return {
      day: window.day,
      calendar: week.access,
      reminders: read.access,
      events,
      next: week.next,
      due,
      gaps: freeGaps(events, now, zone),
      focus: { running: sessions?.running() ?? null, spent },
      evening: isEvening(now, zone)
        ? eveningLines({ done: read.done, focus: spent, events, now })
        : null,
      truncated: read.truncated,
    };
  }

  /** The reminders due and done today. Where Reminders can't be read, none,
   *  with why. */
  private async readReminders(
    window: { from: number; to: number },
    signal?: AbortSignal,
  ): Promise<{
    access: RemindersAccess;
    due: HelperResults['reminder-day']['due'];
    done: HelperResults['reminder-day']['done'];
    truncated: boolean;
  }> {
    const none = (access: RemindersAccess) => ({
      access,
      due: [],
      done: [],
      truncated: false,
    });
    const helper = this.deps.helper();
    if (!helper) return none('unavailable');
    try {
      const read = await helper.day(
        {
          before: window.to,
          doneFrom: window.from,
          doneTo: Math.max(window.from + 1, Math.min(this.now(), window.to)),
        },
        signal,
      );
      return { access: 'allowed', ...read };
    } catch (error) {
      if (isCancelled(error)) throw error;
      if (error instanceof HelperError) {
        if (error.code === 'not-enabled') {
          return none(
            await helper.access(false, signal).catch(() => 'denied' as const),
          );
        }
        if (error.code === 'unsupported-os') return none('unavailable');
      }
      this.deps.log?.(`Reading reminders failed: ${describe(error)}`);
      return none('unavailable');
    }
  }

  /** Asks macOS to let Offlane use the person's reminders, which asks the
   *  person if they never were. Called only as the person asks for it. */
  async allowReminders(signal?: AbortSignal): Promise<RemindersAccess> {
    const helper = this.deps.helper();
    if (!helper) return 'unavailable';
    try {
      return await helper.access(true, signal);
    } catch (error) {
      if (isCancelled(error)) throw error;
      this.deps.log?.(`Asking for reminders failed: ${describe(error)}`);
      throw new TodayError('unavailable');
    }
  }

  /** Ticks a reminder Today listed off; or, with `done` false, back on one
   *  ticked off here. */
  async tick(id: string, done: boolean, signal?: AbortSignal): Promise<void> {
    const known = done ? this.listed.has(id) : this.ticked.has(id);
    if (!known) throw new TodayError('not-listed');
    const { changed } = await this.change((helper) =>
      helper.done({ id, done }, signal),
    );
    if (!changed) throw new TodayError('gone');
    if (done) {
      this.ticked.add(id);
      this.listed.delete(id);
    } else {
      this.ticked.delete(id);
    }
  }

  /** Moves a reminder Today listed to tomorrow, at the same time of day
   *  where it has one. */
  async moveToTomorrow(id: string, signal?: AbortSignal): Promise<void> {
    const reminder = this.listed.get(id);
    if (!reminder) throw new TodayError('not-listed');
    const due = tomorrowDue(reminder.due, this.now(), this.zone());
    const { changed } = await this.change((helper) =>
      helper.move({ id, due }, signal),
    );
    if (!changed) throw new TodayError('gone');
    this.listed.delete(id);
  }

  private async change(
    act: (helper: TodayHelper) => Promise<{ changed: boolean }>,
  ): Promise<{ changed: boolean }> {
    const helper = this.deps.helper();
    if (!helper) throw new TodayError('unavailable');
    try {
      return await act(helper);
    } catch (error) {
      if (isCancelled(error)) throw error;
      if (error instanceof HelperError) {
        if (error.code === 'not-enabled') throw new TodayError('not-allowed');
        if (error.code === 'unsupported-os') {
          throw new TodayError('unavailable');
        }
      }
      this.deps.log?.(`Changing a reminder failed: ${describe(error)}`);
      throw new TodayError('failed');
    }
  }

  /**
   * Focus on This: a Work Session named for a reminder Today listed, until
   * the next event or for half an hour; or for a free time under way, until
   * it ends. Says what was started.
   */
  focus(target: { reminder: string } | { gapStart: number }): string {
    const sessions = this.deps.sessions();
    if (!sessions) throw new TodayError('no-sessions');
    const now = this.now();
    if ('reminder' in target) {
      const reminder = this.listed.get(target.reminder);
      if (!reminder) throw new TodayError('not-listed');
      return sessions.begin(
        reminder.title,
        focusLength(FOCUS_MS, this.events, now),
      );
    }
    // A free time under way is read again from now, so it is found by any
    // moment in it, as it was listed or since.
    const gap = freeGaps(this.events, now, this.zone()).find(
      (one) =>
        one.start <= Math.max(target.gapStart, now) &&
        target.gapStart < one.end,
    );
    if (!gap || !gapUnderWay(gap, now)) throw new TodayError('no-gap');
    return sessions.begin(
      'Focus Time',
      focusLength(gap.end - now, this.events, now),
    );
  }
}
