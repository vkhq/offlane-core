// SPDX-License-Identifier: GPL-3.0-or-later
// Today: the day's events, the reminders due today or late, the free time
// of half an hour or more between events, and in the evening a few lines
// on what got done. A view of Apple's Calendar and Reminders: Offlane keeps
// nothing of its own here but how focus time was spent, which Work
// Sessions already keeps.
//
// Here are the rules, and the checks of what goes to the Mac helper for
// reminders and of what it answers. A reminder's title was written by the
// person, or shared to them by someone else, so it is cleaned before a
// face sees it, as an event's is.
//
// Pure: no Electron, Node or React here.
import { DAY, momentOf, wallTime } from '../launcher/clock';
import type { HelperRequests, HelperResults } from '../helper/protocol';
import { checkCalendarId } from './checks';
import { cleanText } from './events';
import { checkDue, type ReminderDue } from './reminders';
import { type AgendaEvent, dayText, wallOfDay } from './types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ---- What the helper reads

/** A reminder as the helper reads it. */
export interface HelperReminder {
  id: string;
  list: string;
  title: string;
  due: ReminderDue | null;
  /** When it was ticked off, as ms since 1970; null while not done. */
  done: number | null;
}

/** The most reminders the helper sends of each kind. */
export const MOST_REMINDERS = 500;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Keys exactly `names`, no more and no fewer. */
const only = (raw: Json, names: readonly string[]) => {
  const keys = Object.keys(raw);
  return keys.length === names.length && names.every((name) => name in raw);
};

/** A moment, as ms since 1970, from 1970 to 2200. */
const MOST_MS = Date.UTC(2200, 0, 1);
const isMoment = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= 0 &&
  (value as number) <= MOST_MS;

/** The longest title the helper sends, as for an event. */
const TITLE_MOST = 600;

export function checkReminderDayRequest(
  raw: Json,
): HelperRequests['reminder-day'] | null {
  if (!only(raw, ['before', 'doneFrom', 'doneTo'])) return null;
  const { before, doneFrom, doneTo } = raw;
  if (!isMoment(before) || !isMoment(doneFrom) || !isMoment(doneTo)) {
    return null;
  }
  if (doneTo <= doneFrom || doneTo - doneFrom > 2 * DAY) return null;
  return { before, doneFrom, doneTo };
}

export function checkReminderDoneRequest(
  raw: Json,
): HelperRequests['reminder-done'] | null {
  if (!only(raw, ['id', 'done']) || typeof raw.done !== 'boolean') return null;
  const id = checkCalendarId(raw.id);
  return id === null ? null : { id, done: raw.done };
}

export function checkReminderMoveRequest(
  raw: Json,
): HelperRequests['reminder-move'] | null {
  if (!only(raw, ['id', 'due'])) return null;
  const id = checkCalendarId(raw.id);
  const due = checkDue(raw.due);
  return id !== null && due ? { id, due } : null;
}

function reminderOf(raw: unknown): HelperReminder | null {
  if (!isObject(raw) || !only(raw, ['id', 'list', 'title', 'due', 'done'])) {
    return null;
  }
  const id = checkCalendarId(raw.id);
  const list = checkCalendarId(raw.list);
  if (id === null || list === null) return null;
  if (typeof raw.title !== 'string' || raw.title.length > TITLE_MOST) {
    return null;
  }
  let due: ReminderDue | null = null;
  if (raw.due !== null) {
    due = checkDue(raw.due);
    if (!due) return null;
  }
  if (raw.done !== null && !isMoment(raw.done)) return null;
  return { id, list, title: raw.title, due, done: raw.done as number | null };
}

function remindersOf(raw: unknown): HelperReminder[] | null {
  if (!Array.isArray(raw) || raw.length > MOST_REMINDERS) return null;
  const reminders: HelperReminder[] = [];
  for (const item of raw) {
    const reminder = reminderOf(item);
    if (!reminder) return null;
    reminders.push(reminder);
  }
  return reminders;
}

export function checkReminderDayResult(
  raw: Json,
): HelperResults['reminder-day'] | null {
  if (!only(raw, ['due', 'done', 'truncated'])) return null;
  if (typeof raw.truncated !== 'boolean') return null;
  const due = remindersOf(raw.due);
  const done = remindersOf(raw.done);
  return due && done ? { due, done, truncated: raw.truncated } : null;
}

export function checkChangedResult(raw: Json): { changed: boolean } | null {
  return only(raw, ['changed']) && typeof raw.changed === 'boolean'
    ? { changed: raw.changed }
    : null;
}

// ---- The day

/** Today where the Mac is: from its start to the start of tomorrow. */
export function todayWindow(
  now: number,
  timeZone: string,
): { day: string; from: number; to: number } {
  const today = Math.floor(wallTime(now, timeZone) / DAY) * DAY;
  return {
    day: dayText(today),
    from: momentOf(today, timeZone),
    to: momentOf(today + DAY, timeZone),
  };
}

/** A reminder as Today shows it. */
export interface TodayReminder {
  id: string;
  title: string;
  due: ReminderDue;
  /** Due before today, or at a time already past. */
  late: boolean;
}

/** The moment a due reminder is late from: the start of the day after a
 *  day it is due, or its time. */
function lateFrom(due: ReminderDue, timeZone: string): number {
  if (due.kind === 'timed') return due.at;
  return momentOf(wallOfDay(due.day) + DAY, timeZone);
}

/** The reminders Today lists: not done, due today or before, the late
 *  first, each in the order it was due. Those with no date are left out. */
export function todayReminders(
  reminders: readonly HelperReminder[],
  now: number,
  timeZone: string,
): TodayReminder[] {
  const { to } = todayWindow(now, timeZone);
  const listed: (TodayReminder & { at: number })[] = [];
  for (const reminder of reminders) {
    const { due } = reminder;
    if (!due || reminder.done !== null) continue;
    const at =
      due.kind === 'timed' ? due.at : momentOf(wallOfDay(due.day), timeZone);
    if (at >= to) continue;
    listed.push({
      id: reminder.id,
      title: cleanText(reminder.title, 200) || 'No Title',
      due,
      late: lateFrom(due, timeZone) <= now,
      at,
    });
  }
  listed.sort(
    (a, b) =>
      Number(b.late) - Number(a.late) ||
      a.at - b.at ||
      a.title.localeCompare(b.title),
  );
  return listed.map(({ at: _at, ...reminder }) => reminder);
}

/** When a reminder moved to tomorrow is due: tomorrow, at the same time
 *  of day where it had one. */
export function tomorrowDue(
  due: ReminderDue,
  now: number,
  timeZone: string,
): ReminderDue {
  const today = Math.floor(wallTime(now, timeZone) / DAY) * DAY;
  const tomorrow = today + DAY;
  if (due.kind === 'day') return { kind: 'day', day: dayText(tomorrow) };
  const timeOfDay = ((wallTime(due.at, timeZone) % DAY) + DAY) % DAY;
  return { kind: 'timed', at: momentOf(tomorrow + timeOfDay, timeZone) };
}

// ---- Free time

/** Free time is looked for between these hours of the day, so the night
 *  isn't offered as time to work. */
export const DAY_HOURS = { from: 8, to: 20 } as const;
/** The shortest free time listed. */
export const SHORTEST_GAP_MS = 30 * MINUTE;
/** The most free times listed. */
export const MOST_GAPS = 12;

export interface FreeGap {
  start: number;
  end: number;
}

/** The time taken by events that keep the person busy: timed, not
 *  declined. All-day events, such as a holiday or a birthday, don't. */
const busy = (events: readonly AgendaEvent[]) =>
  events
    .filter(
      (event) => !event.allDay && !event.declined && event.end > event.start,
    )
    .map((event) => ({ start: event.start, end: event.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

/**
 * The free times of half an hour or more left today, between the day's
 * hours: from now, or the start of those hours, to their end. Events that
 * overlap are taken together, so a gap is never inside one.
 */
export function freeGaps(
  events: readonly AgendaEvent[],
  now: number,
  timeZone: string,
): FreeGap[] {
  const today = Math.floor(wallTime(now, timeZone) / DAY) * DAY;
  const dayStart = momentOf(today + DAY_HOURS.from * HOUR, timeZone);
  const dayEnd = momentOf(today + DAY_HOURS.to * HOUR, timeZone);
  let cursor = Math.max(now, dayStart);
  const gaps: FreeGap[] = [];
  const add = (start: number, end: number) => {
    if (end - start >= SHORTEST_GAP_MS && gaps.length < MOST_GAPS) {
      gaps.push({ start, end });
    }
  };
  for (const taken of busy(events)) {
    if (taken.end <= cursor) continue;
    if (taken.start >= dayEnd) break;
    if (taken.start > cursor) add(cursor, Math.min(taken.start, dayEnd));
    cursor = Math.max(cursor, taken.end);
    if (cursor >= dayEnd) break;
  }
  if (cursor < dayEnd) add(cursor, dayEnd);
  return gaps;
}

/** The events Today lists: those on today where the Mac is. */
export function todayEvents(
  events: readonly AgendaEvent[],
  now: number,
  timeZone: string,
): AgendaEvent[] {
  const { from, to, day } = todayWindow(now, timeZone);
  return events.filter((event) =>
    event.allDay && event.days
      ? event.days.first <= day && day < event.days.after
      : event.start < to && event.end > from,
  );
}

// ---- Focus on This

/** How long a focus on a reminder lasts at most: until the next event,
 *  where that is sooner. */
export const FOCUS_MS = 30 * MINUTE;
/** The shortest focus, as a Work Session's shortest. */
export const SHORTEST_FOCUS_MS = 5 * MINUTE;
/** The longest focus, as a Work Session's longest. */
export const LONGEST_FOCUS_MS = 12 * HOUR;

/** Rounded down to a whole minute. */
const wholeMinutes = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;

/** How long a focus started now lasts: `wanted`, cut short where an event
 *  begins sooner, and never under five minutes. */
export function focusLength(
  wanted: number,
  events: readonly AgendaEvent[],
  now: number,
): number {
  const nextBusy = busy(events).find((taken) => taken.start > now);
  const room = nextBusy ? nextBusy.start - now : wanted;
  const length = wholeMinutes(Math.min(wanted, room, LONGEST_FOCUS_MS));
  return Math.max(SHORTEST_FOCUS_MS, length);
}

/** Whether a gap is under way, so focus can start in it now. */
export const gapUnderWay = (gap: FreeGap, now: number) =>
  gap.start <= now && now < gap.end - SHORTEST_FOCUS_MS;

// ---- The evening

/** From this hour, Today says what got done. */
export const EVENING_HOUR = 17;

/** Whether it is evening where the Mac is. */
export const isEvening = (now: number, timeZone: string) =>
  ((wallTime(now, timeZone) % DAY) + DAY) % DAY >= EVENING_HOUR * HOUR;

/** A focus kept today: its goal and how long. */
export interface FocusSpent {
  goal: string;
  worked: number;
}

/** A span of time in words: "45 min", "1 h", "2 h 10 min". */
export function spentWords(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0
    ? `${String(hours)} h`
    : `${String(hours)} h ${String(rest)} min`;
}

/** The most names listed on one line. */
const LINE_NAMES = 3;

/** Names in a line: the first few, then how many more. */
function namesLine(names: readonly string[]): string {
  const shown = names.slice(0, LINE_NAMES).map((name) => cleanText(name, 60));
  const more = names.length - shown.length;
  return more > 0
    ? `${shown.join(', ')} and ${String(more)} more`
    : shown.join(', ');
}

/** A few lines on what got done today: reminders ticked off, focus kept,
 *  and events had. */
export function eveningLines(input: {
  done: readonly { title: string }[];
  focus: readonly FocusSpent[];
  events: readonly AgendaEvent[];
  now: number;
}): string[] {
  const lines: string[] = [];
  const { done, focus } = input;
  if (done.length > 0) {
    const count =
      done.length === 1 ? '1 reminder' : `${String(done.length)} reminders`;
    lines.push(
      `Ticked off ${count}: ${namesLine(done.map((one) => one.title))}`,
    );
  }
  const kept = focus.filter((one) => one.worked >= MINUTE);
  if (kept.length > 0) {
    const total = kept.reduce((sum, one) => sum + one.worked, 0);
    const byGoal = kept.map((one) => `${one.goal} (${spentWords(one.worked)})`);
    lines.push(`Focused ${spentWords(total)}: ${namesLine(byGoal)}`);
  }
  const had = input.events.filter(
    (event) => !event.allDay && !event.declined && event.end <= input.now,
  );
  if (had.length > 0) {
    lines.push(
      had.length === 1 ? 'Had 1 event' : `Had ${String(had.length)} events`,
    );
  }
  if (lines.length === 0) lines.push('Nothing ticked off or focused on yet');
  return lines;
}
