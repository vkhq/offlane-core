// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda: the person's events for the week ahead from the calendars
// they chose, the next one and its call, and an event added from a typed
// sentence. Apple's Calendar keeps the events; Offlane reads them through
// the Mac helper each time and keeps them only in memory, for a minute,
// so a face that asks again soon doesn't start the helper again.
//
// Calendar access is never asked for by itself: `allow` is the one way it
// is asked, called only as the person asks for it. Until then, and once it
// is refused, the Agenda says so and reads nothing. Where Calendar allows
// adding events only, events can be added but none are read.
//
// The one owner of the calendars chosen (./store.ts) and of what is kept
// in memory. Every rule is pure, in shared/agenda/. No Electron import: the
// helper, the clock and the time zone are passed in, so tests run it with
// fakes.
import { checkCalendarChoice } from '../../shared/agenda/checks';
import {
  agendaEventOf,
  agendaWindow,
  byStart,
  cleanText,
  nextEvent,
} from '../../shared/agenda/events';
import { readEventSentence } from '../../shared/agenda/sentence';
import type {
  AgendaAccess,
  AgendaEvent,
  CalendarAccess,
  CalendarInfo,
  EventDraft,
} from '../../shared/agenda/types';
import type {
  HelperRequests,
  HelperResults,
} from '../../shared/helper/protocol';
import { HelperError, type HelperRun } from '../helper/run';
import type { AgendaStore, CalendarChoice } from './store';

/** What the Agenda asks of the Mac helper. */
export interface AgendaHelper {
  /** What Calendar allows; macOS asks the person first where `ask`. */
  access(ask: boolean, signal?: AbortSignal): Promise<CalendarAccess>;
  calendars(signal?: AbortSignal): Promise<CalendarInfo[]>;
  events(
    request: HelperRequests['calendar-events'],
    signal?: AbortSignal,
  ): Promise<HelperResults['calendar-events']>;
  add(
    request: HelperRequests['calendar-add'],
    signal?: AbortSignal,
  ): Promise<HelperResults['calendar-add']>;
}

/** The helper's calendar commands, through `run`. */
export function helperAgenda(run: HelperRun): AgendaHelper {
  return {
    access: async (ask, signal) =>
      (await run('calendar-access', { ask }, { signal })).access,
    calendars: async (signal) =>
      (await run('calendar-list', {}, { signal })).calendars,
    events: (request, signal) => run('calendar-events', request, { signal }),
    add: (request, signal) => run('calendar-add', request, { signal }),
  };
}

/** Why the Agenda couldn't do what it was asked, in words for the person. */
export const AGENDA_WORDS = {
  'not-allowed': "Offlane isn't allowed to use your calendars.",
  unavailable: "Calendars can't be used on this Mac.",
  'no-event': "That doesn't say when.",
  'no-calendar': "That calendar can't be added to.",
  'read-failed': "Your calendars couldn't be read.",
  'add-failed': "The event couldn't be added.",
  'bad-choice': "Those calendars can't be chosen.",
} as const;

export type AgendaReason = keyof typeof AGENDA_WORDS;

export class AgendaError extends Error {
  constructor(readonly reason: AgendaReason) {
    super(AGENDA_WORDS[reason]);
    this.name = 'AgendaError';
  }
}

/** The week ahead, as a face is given it. Empty, with the reason in
 *  `access`, where Calendar can't be read. */
export interface AgendaWeek {
  access: AgendaAccess;
  from: number;
  to: number;
  events: AgendaEvent[];
  next: AgendaEvent | null;
  /** There were more events than one answer holds: the latest are left
   *  out. */
  truncated: boolean;
}

/** The person's calendars, and which of them the Agenda reads. */
export interface AgendaCalendars {
  access: AgendaAccess;
  calendars: CalendarInfo[];
  /** By id; null for every one. */
  chosen: CalendarChoice;
}

export interface AgendaDeps {
  /** The helper; null where there is none, as off a Mac or in the tests'
   *  hidden mode. */
  helper: () => AgendaHelper | null;
  store: Pick<AgendaStore, 'choice' | 'setChoice'>;
  now?: () => number;
  /** Where the Mac is: decides what today is. */
  timeZone?: () => string;
  /** Decides the order of a day and month typed in numbers. */
  locale?: () => string;
  log?: (message: string) => void;
}

/** How long a week read is kept before it is read again. */
export const KEPT_MS = 60_000;

/** The longest a calendar's name is shown. */
const SHOWN_NAME = 100;

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Whether an error is a request being cancelled, which is passed on as
 *  it is. */
const isCancelled = (error: unknown) =>
  error instanceof HelperError && error.code === 'cancelled';

export class Agenda {
  private kept: { key: string; at: number; week: AgendaWeek } | null = null;

  constructor(private readonly deps: AgendaDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private zone(): string {
    return (this.deps.timeZone ?? localZone)();
  }

  /** Forgets the week kept: the calendars or the access changed, or an
   *  event was added. */
  private forget(): void {
    this.kept = null;
  }

  /** Reads the week again when next asked: an event was taken back. */
  refresh(): void {
    this.forget();
  }

  /** What Calendar allows now. Never asks. */
  async access(signal?: AbortSignal): Promise<AgendaAccess> {
    const helper = this.deps.helper();
    if (!helper) return 'unavailable';
    try {
      return await helper.access(false, signal);
    } catch (error) {
      throw this.readError(error);
    }
  }

  /** Asks macOS to let Offlane use the person's calendars, which asks the
   *  person if they never were. Called only as the person asks for it. */
  async allow(signal?: AbortSignal): Promise<AgendaAccess> {
    const helper = this.deps.helper();
    if (!helper) return 'unavailable';
    try {
      return await helper.access(true, signal);
    } catch (error) {
      throw this.readError(error);
    } finally {
      this.forget();
    }
  }

  /** The person's calendars, and which are chosen. None are listed until
   *  Calendar can be read. */
  async calendars(signal?: AbortSignal): Promise<AgendaCalendars> {
    const chosen = await this.deps.store.choice();
    const helper = this.deps.helper();
    if (!helper) return { access: 'unavailable', calendars: [], chosen };
    let listed: CalendarInfo[];
    try {
      listed = await helper.calendars(signal);
    } catch (error) {
      if (error instanceof HelperError && error.code === 'not-enabled') {
        return { access: await this.access(signal), calendars: [], chosen };
      }
      throw this.readError(error);
    }
    const calendars = listed.map((calendar) => ({
      ...calendar,
      title: cleanText(calendar.title, SHOWN_NAME),
      account: cleanText(calendar.account, SHOWN_NAME),
    }));
    return { access: 'allowed', calendars, chosen };
  }

  /** Chooses the calendars the Agenda reads, by id; null for every one. */
  async choose(raw: unknown): Promise<CalendarChoice> {
    const choice = checkCalendarChoice(raw);
    if (choice === false) throw new AgendaError('bad-choice');
    this.forget();
    return this.deps.store.setChoice(choice);
  }

  /** The week ahead, from the start of today. */
  async week(signal?: AbortSignal): Promise<AgendaWeek> {
    const now = this.now();
    const { from, to } = agendaWindow(now, this.zone());
    const empty = (access: AgendaAccess): AgendaWeek => ({
      access,
      from,
      to,
      events: [],
      next: null,
      truncated: false,
    });
    const helper = this.deps.helper();
    if (!helper) return empty('unavailable');
    const chosen = await this.deps.store.choice();
    const key = JSON.stringify([from, chosen]);
    const kept = this.kept;
    if (kept && kept.key === key && now - kept.at < KEPT_MS && now >= kept.at) {
      // The next event moves on as time does, even within the minute.
      return { ...kept.week, next: nextEvent(kept.week.events, now) };
    }
    let read: HelperResults['calendar-events'];
    try {
      read = await helper.events({ from, to, calendars: chosen }, signal);
    } catch (error) {
      if (error instanceof HelperError && error.code === 'not-enabled') {
        return empty(await this.access(signal));
      }
      throw this.readError(error);
    }
    const events = read.events.map(agendaEventOf).sort(byStart);
    const week: AgendaWeek = {
      access: 'allowed',
      from,
      to,
      events,
      next: nextEvent(events, now),
      truncated: read.truncated,
    };
    this.kept = { key, at: now, week };
    return week;
  }

  /** The event a typed sentence describes, or null; nothing is added. */
  read(text: unknown): EventDraft | null {
    if (typeof text !== 'string') return null;
    return readEventSentence(text, {
      now: this.now(),
      timeZone: this.zone(),
      locale: this.deps.locale?.(),
    });
  }

  /** Adds the event a typed sentence describes, to the calendar with this
   *  id, or to the one macOS adds new events to. */
  async add(
    text: unknown,
    calendar: string | null,
    signal?: AbortSignal,
  ): Promise<{ id: string; calendar: string; draft: EventDraft }> {
    const draft = this.read(text);
    if (!draft) throw new AgendaError('no-event');
    const helper = this.deps.helper();
    if (!helper) throw new AgendaError('unavailable');
    try {
      const added = await helper.add(
        {
          title: draft.title,
          location: draft.location,
          when: draft.when,
          calendar,
        },
        signal,
      );
      return { ...added, draft };
    } catch (error) {
      if (isCancelled(error)) throw error;
      if (error instanceof HelperError) {
        if (error.code === 'not-enabled') throw new AgendaError('not-allowed');
        if (error.code === 'unreadable') throw new AgendaError('no-calendar');
        if (error.code === 'unsupported-os') {
          throw new AgendaError('unavailable');
        }
      }
      this.deps.log?.(`Adding an event failed: ${describe(error)}`);
      throw new AgendaError('add-failed');
    } finally {
      this.forget();
    }
  }

  /** What a failed read is passed on as: the words for it, the cause only
   *  in the log. */
  private readError(error: unknown): unknown {
    if (isCancelled(error)) return error;
    if (error instanceof HelperError && error.code === 'unsupported-os') {
      return new AgendaError('unavailable');
    }
    this.deps.log?.(`Reading calendars failed: ${describe(error)}`);
    return new AgendaError('read-failed');
  }
}

/** An error for the log: its code and name, never an event's words. */
function describe(error: unknown): string {
  if (error instanceof HelperError) return `helper ${error.code}`;
  return error instanceof Error ? error.name : 'unknown';
}
