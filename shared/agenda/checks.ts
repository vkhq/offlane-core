// SPDX-License-Identifier: GPL-3.0-or-later
// Checks of what goes to the Mac helper for the Agenda and of what it
// answers, as shared/helper/checks.ts does for its other commands: each
// returns a fresh copy holding only what the protocol names, or null. An
// event's words are only checked for their size here; they are cleaned
// before a face sees them (./events.ts).
//
// Pure: no Electron, Node or React here.
import type { HelperRequests, HelperResults } from '../helper/protocol';
import {
  AGENDA_LIMITS,
  CALENDAR_ACCESS,
  type CalendarAccess,
  type CalendarInfo,
  type EventDays,
  type EventWhen,
  type HelperEvent,
  isDayText,
  MAX_ADD_DAYS,
  MAX_READ_SPAN_MS,
} from './types';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keys exactly `names`, no more and no fewer. */
const only = (raw: Json, names: readonly string[]) => {
  const keys = Object.keys(raw);
  return keys.length === names.length && names.every((name) => name in raw);
};

/** A string of at most `max` characters, or null. */
const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length <= max ? value : null;

// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** An id EventKit gives a calendar or an event: some text, without
 *  controls. */
export function checkCalendarId(value: unknown): string | null {
  const id = text(value, AGENDA_LIMITS.id);
  return id && !CONTROL.test(id) ? id : null;
}

/** A moment, as ms since 1970, from 1970 to 2200. */
const MOST_MS = Date.UTC(2200, 0, 1);
const moment = (value: unknown): number | null =>
  Number.isSafeInteger(value) &&
  (value as number) >= 0 &&
  (value as number) <= MOST_MS
    ? (value as number)
    : null;

const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;

const isAccess = (value: unknown): value is CalendarAccess =>
  CALENDAR_ACCESS.includes(value as CalendarAccess);

/** The calendars to read, by id, each once; null for all of them. */
export function checkCalendarChoice(value: unknown): string[] | null | false {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > AGENDA_LIMITS.calendars) {
    return false;
  }
  const ids: string[] = [];
  for (const item of value) {
    const id = checkCalendarId(item);
    if (id === null) return false;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** When an event to be added happens, checked. */
export function checkWhen(raw: unknown): EventWhen | null {
  if (!isObject(raw)) return null;
  if (raw.kind === 'timed') {
    if (!only(raw, ['kind', 'start', 'end'])) return null;
    const start = moment(raw.start);
    const end = moment(raw.end);
    if (start === null || end === null || end <= start) return null;
    if (end - start > MAX_READ_SPAN_MS) return null;
    return { kind: 'timed', start, end };
  }
  if (raw.kind === 'all-day') {
    if (!only(raw, ['kind', 'day', 'days'])) return null;
    const { day, days } = raw;
    if (!isDayText(day)) return null;
    if (!Number.isSafeInteger(days)) return null;
    if ((days as number) < 1 || (days as number) > MAX_ADD_DAYS) return null;
    return { kind: 'all-day', day, days: days as number };
  }
  return null;
}

export function checkAccessRequest(
  raw: Json,
): HelperRequests['calendar-access'] | null {
  return only(raw, ['ask']) && typeof raw.ask === 'boolean'
    ? { ask: raw.ask }
    : null;
}

export function checkListRequest(
  raw: Json,
): HelperRequests['calendar-list'] | null {
  return only(raw, []) ? {} : null;
}

export function checkEventsRequest(
  raw: Json,
): HelperRequests['calendar-events'] | null {
  if (!only(raw, ['from', 'to', 'calendars'])) return null;
  const from = moment(raw.from);
  const to = moment(raw.to);
  if (from === null || to === null || to <= from) return null;
  if (to - from > MAX_READ_SPAN_MS) return null;
  const calendars = checkCalendarChoice(raw.calendars);
  if (calendars === false) return null;
  return { from, to, calendars };
}

export function checkAddRequest(
  raw: Json,
): HelperRequests['calendar-add'] | null {
  if (!only(raw, ['title', 'location', 'when', 'calendar'])) return null;
  const title = text(raw.title, AGENDA_LIMITS.title);
  if (!title || title.trim() === '' || CONTROL.test(title)) return null;
  let location: string | null = null;
  if (raw.location !== null) {
    location = text(raw.location, AGENDA_LIMITS.location);
    if (location === null || CONTROL.test(location)) return null;
  }
  const when = checkWhen(raw.when);
  if (!when) return null;
  let calendar: string | null = null;
  if (raw.calendar !== null) {
    calendar = checkCalendarId(raw.calendar);
    if (calendar === null) return null;
  }
  return { title, location, when, calendar };
}

export function checkAccessResult(
  raw: Json,
): HelperResults['calendar-access'] | null {
  return only(raw, ['access']) && isAccess(raw.access)
    ? { access: raw.access }
    : null;
}

function calendarInfo(raw: unknown): CalendarInfo | null {
  if (!isObject(raw)) return null;
  const id = checkCalendarId(raw.id);
  const title = text(raw.title, AGENDA_LIMITS.title);
  const account = text(raw.account, AGENDA_LIMITS.account);
  if (id === null || title === null || account === null) return null;
  if (typeof raw.writable !== 'boolean') return null;
  let colour: string | null = null;
  if (raw.colour !== null) {
    if (typeof raw.colour !== 'string' || !/^#[0-9a-f]{6}$/.test(raw.colour)) {
      return null;
    }
    colour = raw.colour;
  }
  return { id, title, account, colour, writable: raw.writable };
}

export function checkListResult(
  raw: Json,
): HelperResults['calendar-list'] | null {
  if (!Array.isArray(raw.calendars)) return null;
  if (raw.calendars.length > AGENDA_LIMITS.calendars) return null;
  const calendars: CalendarInfo[] = [];
  for (const item of raw.calendars) {
    const calendar = calendarInfo(item);
    if (!calendar) return null;
    calendars.push(calendar);
  }
  return { calendars };
}

function eventDays(raw: unknown): EventDays | null {
  if (!isObject(raw) || !only(raw, ['first', 'after'])) return null;
  const { first, after } = raw;
  if (!isDayText(first) || !isDayText(after) || after <= first) return null;
  return { first, after };
}

/** One event as the helper read it, or null. */
export function checkHelperEvent(raw: unknown): HelperEvent | null {
  if (!isObject(raw)) return null;
  const id = checkCalendarId(raw.id);
  const calendar = checkCalendarId(raw.calendar);
  const title = text(raw.title, AGENDA_LIMITS.title);
  const location = text(raw.location, AGENDA_LIMITS.location);
  const url = text(raw.url, AGENDA_LIMITS.link);
  const start = moment(raw.start);
  const end = moment(raw.end);
  if (id === null || calendar === null || title === null) return null;
  if (location === null || url === null) return null;
  if (start === null || end === null || end < start) return null;
  if (typeof raw.allDay !== 'boolean' || typeof raw.declined !== 'boolean') {
    return null;
  }
  let days: EventDays | null = null;
  if (raw.allDay) {
    days = eventDays(raw.days);
    if (!days) return null;
  } else if (raw.days !== null) {
    return null;
  }
  let timeZone: string | null = null;
  if (raw.timeZone !== null) {
    if (typeof raw.timeZone !== 'string' || !TIME_ZONE.test(raw.timeZone)) {
      return null;
    }
    timeZone = raw.timeZone;
  }
  if (!Array.isArray(raw.links) || raw.links.length > AGENDA_LIMITS.links) {
    return null;
  }
  const links: string[] = [];
  for (const item of raw.links) {
    const link = text(item, AGENDA_LIMITS.link);
    if (link === null) return null;
    links.push(link);
  }
  return {
    id,
    calendar,
    title,
    start,
    end,
    allDay: raw.allDay,
    days,
    timeZone,
    location,
    url,
    links,
    declined: raw.declined,
  };
}

export function checkEventsResult(
  raw: Json,
): HelperResults['calendar-events'] | null {
  if (!Array.isArray(raw.events) || typeof raw.truncated !== 'boolean') {
    return null;
  }
  if (raw.events.length > AGENDA_LIMITS.events) return null;
  const events: HelperEvent[] = [];
  for (const item of raw.events) {
    const event = checkHelperEvent(item);
    if (!event) return null;
    events.push(event);
  }
  return { events, truncated: raw.truncated };
}

export function checkAddResult(
  raw: Json,
): HelperResults['calendar-add'] | null {
  const id = checkCalendarId(raw.id);
  const calendar = checkCalendarId(raw.calendar);
  return id && calendar ? { id, calendar } : null;
}
