// SPDX-License-Identifier: GPL-3.0-or-later
// Reminders' shapes, for Quick Add: whether Offlane may use the person's
// reminders, their lists, a reminder to be added and when it repeats, and
// the checks of what goes to the Mac helper for them and of what it
// answers. Apple's Reminders keeps every reminder; Offlane only adds one
// the person typed, and takes back one it added when asked to undo.
//
// Pure: no Electron, Node or React here.
import type { HelperRequests, HelperResults } from '../helper/protocol';
import { checkCalendarId } from './checks';
import { AGENDA_LIMITS, type CalendarInfo, isDayText } from './types';

/** Whether macOS lets Offlane use the person's reminders: allowed, refused
 *  by the person, never asked, or kept from them by a profile. Reminders
 *  has no adding-only access, as Calendar has. */
export type ReminderAccess = 'allowed' | 'denied' | 'not-asked' | 'restricted';

export const REMINDER_ACCESS: readonly ReminderAccess[] = [
  'allowed',
  'denied',
  'not-asked',
  'restricted',
];

/** As a face is told it: also `unavailable` where there is no helper to
 *  ask, as off a Mac. */
export type RemindersAccess = ReminderAccess | 'unavailable';

/** One of the person's lists of reminders, shaped as a calendar is. */
export type ReminderList = CalendarInfo;

/** When a reminder is due: on a day of the Mac's own calendar, or at a
 *  moment, which also sets an alert then. */
export type ReminderDue =
  | { kind: 'day'; day: string }
  | { kind: 'timed'; at: number };

/** How often a reminder comes back. */
export type RepeatUnit = 'day' | 'week' | 'month' | 'year';

export const REPEAT_UNITS: readonly RepeatUnit[] = [
  'day',
  'week',
  'month',
  'year',
];

/** When a reminder repeats: every `interval` units, and for a weekly one
 *  on these days of the week (0 is Sunday), or on the day it is due where
 *  null. */
export interface ReminderRepeat {
  unit: RepeatUnit;
  interval: number;
  weekdays: number[] | null;
}

/** The longest gap a repeat may have, in its units. */
export const MAX_REPEAT_INTERVAL = 99;

/** Limits on what is added, in UTF-16 units as JavaScript counts them. */
export const REMINDER_LIMITS = {
  /** What is attached, such as selected text. */
  notes: 10_000,
  link: AGENDA_LIMITS.link,
} as const;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Keys exactly `names`, no more and no fewer. */
const only = (raw: Json, names: readonly string[]) => {
  const keys = Object.keys(raw);
  return keys.length === names.length && names.every((name) => name in raw);
};

// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// Notes keep their lines and tabs, but no other controls.
// oxlint-disable-next-line no-control-regex
const NOTES_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** A moment, as ms since 1970, from 1970 to 2200. */
const MOST_MS = Date.UTC(2200, 0, 1);
const isMoment = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= 0 &&
  (value as number) <= MOST_MS;

/** A link that may be attached to a reminder: an http or https address,
 *  written as the URL parser writes it, so it is exactly what was checked.
 *  Null for anything else. */
export function checkReminderLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > REMINDER_LIMITS.link) {
    return null;
  }
  if (CONTROL.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // A name and password in a link would be kept in Reminders in plain.
  if (url.username !== '' || url.password !== '') return null;
  const written = url.href;
  return written.length <= REMINDER_LIMITS.link ? written : null;
}

/** When a reminder is due, checked. */
export function checkDue(raw: unknown): ReminderDue | null {
  if (!isObject(raw)) return null;
  if (raw.kind === 'day') {
    return only(raw, ['kind', 'day']) && isDayText(raw.day)
      ? { kind: 'day', day: raw.day }
      : null;
  }
  if (raw.kind === 'timed') {
    return only(raw, ['kind', 'at']) && isMoment(raw.at)
      ? { kind: 'timed', at: raw.at }
      : null;
  }
  return null;
}

/** When a reminder repeats, checked: days of the week only for a weekly
 *  one, each once, in order. */
export function checkRepeat(raw: unknown): ReminderRepeat | null {
  if (!isObject(raw) || !only(raw, ['unit', 'interval', 'weekdays'])) {
    return null;
  }
  const { unit, interval, weekdays } = raw;
  if (!REPEAT_UNITS.includes(unit as RepeatUnit)) return null;
  if (!Number.isSafeInteger(interval)) return null;
  if ((interval as number) < 1 || (interval as number) > MAX_REPEAT_INTERVAL) {
    return null;
  }
  if (weekdays === null) {
    return { unit: unit as RepeatUnit, interval: interval as number, weekdays };
  }
  if (unit !== 'week' || !Array.isArray(weekdays)) return null;
  if (weekdays.length < 1 || weekdays.length > 7) return null;
  const days = new Set<number>();
  for (const day of weekdays) {
    if (!Number.isSafeInteger(day) || day < 0 || day > 6) return null;
    days.add(day as number);
  }
  if (days.size !== weekdays.length) return null;
  return {
    unit: 'week',
    interval: interval as number,
    weekdays: [...days].sort((a, b) => a - b),
  };
}

// ---- What goes to the helper, and what it answers

export function checkReminderAccessRequest(
  raw: Json,
): HelperRequests['reminder-access'] | null {
  return only(raw, ['ask']) && typeof raw.ask === 'boolean'
    ? { ask: raw.ask }
    : null;
}

export function checkReminderListsRequest(
  raw: Json,
): HelperRequests['reminder-lists'] | null {
  return only(raw, []) ? {} : null;
}

export function checkReminderAddRequest(
  raw: Json,
): HelperRequests['reminder-add'] | null {
  if (!only(raw, ['title', 'notes', 'link', 'list', 'due', 'repeat'])) {
    return null;
  }
  const { title } = raw;
  if (typeof title !== 'string' || title.length > AGENDA_LIMITS.title) {
    return null;
  }
  if (title.trim() === '' || CONTROL.test(title)) return null;
  let notes: string | null = null;
  if (raw.notes !== null) {
    if (typeof raw.notes !== 'string') return null;
    if (raw.notes.length > REMINDER_LIMITS.notes) return null;
    if (NOTES_CONTROL.test(raw.notes)) return null;
    notes = raw.notes;
  }
  let link: string | null = null;
  if (raw.link !== null) {
    link = checkReminderLink(raw.link);
    if (link === null || link !== raw.link) return null;
  }
  let list: string | null = null;
  if (raw.list !== null) {
    list = checkCalendarId(raw.list);
    if (list === null) return null;
  }
  let due: ReminderDue | null = null;
  if (raw.due !== null) {
    due = checkDue(raw.due);
    if (!due) return null;
  }
  let repeat: ReminderRepeat | null = null;
  if (raw.repeat !== null) {
    repeat = checkRepeat(raw.repeat);
    // Reminders repeats only one that is due.
    if (!repeat || !due) return null;
  }
  return { title, notes, link, list, due, repeat };
}

/** Taking back a reminder or an event Offlane added, by EventKit's id. */
export function checkRemoveRequest(raw: Json): { id: string } | null {
  if (!only(raw, ['id'])) return null;
  const id = checkCalendarId(raw.id);
  return id === null ? null : { id };
}

export function checkReminderAccessResult(
  raw: Json,
): HelperResults['reminder-access'] | null {
  return only(raw, ['access']) &&
    REMINDER_ACCESS.includes(raw.access as ReminderAccess)
    ? { access: raw.access as ReminderAccess }
    : null;
}

function listOf(raw: unknown): ReminderList | null {
  if (!isObject(raw)) return null;
  const id = checkCalendarId(raw.id);
  const { title, account, writable } = raw;
  if (id === null || typeof writable !== 'boolean') return null;
  if (typeof title !== 'string' || title.length > AGENDA_LIMITS.title) {
    return null;
  }
  if (typeof account !== 'string' || account.length > AGENDA_LIMITS.account) {
    return null;
  }
  let colour: string | null = null;
  if (raw.colour !== null) {
    if (typeof raw.colour !== 'string' || !/^#[0-9a-f]{6}$/.test(raw.colour)) {
      return null;
    }
    colour = raw.colour;
  }
  return { id, title, account, colour, writable };
}

export function checkReminderListsResult(
  raw: Json,
): HelperResults['reminder-lists'] | null {
  if (!only(raw, ['lists', 'default'])) return null;
  if (!Array.isArray(raw.lists)) return null;
  if (raw.lists.length > AGENDA_LIMITS.calendars) return null;
  const lists: ReminderList[] = [];
  for (const item of raw.lists) {
    const list = listOf(item);
    if (!list) return null;
    lists.push(list);
  }
  let chosen: string | null = null;
  if (raw.default !== null) {
    chosen = checkCalendarId(raw.default);
    if (chosen === null) return null;
  }
  return { lists, default: chosen };
}

export function checkReminderAddResult(
  raw: Json,
): HelperResults['reminder-add'] | null {
  if (!only(raw, ['id', 'list'])) return null;
  const id = checkCalendarId(raw.id);
  const list = checkCalendarId(raw.list);
  return id && list ? { id, list } : null;
}

export function checkRemoveResult(raw: Json): { removed: boolean } | null {
  return only(raw, ['removed']) && typeof raw.removed === 'boolean'
    ? { removed: raw.removed }
    : null;
}
