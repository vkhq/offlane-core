// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda on screen: how long until the next event, said in a few
// words; the line a menu bar can show; the Agenda's rows, a day at a time;
// and when the one notification before an event is due. A face draws what
// these describe, and Join and Record This Meeting are effects the core
// hands it: Join opens a call link only once it is checked against the
// table of known services again, and never starts a recording; Record
// This Meeting only opens the recorder, which waits for the person.
//
// The notification is off until the person turns it on. Each event is
// told of once: what was told is kept by the core, so starting it again
// never tells of the same event twice.
//
// Pure: no Electron, Node or React here.
import { DAY, wallTime } from '../launcher/clock';
import type { LauncherItem, ScoredItem } from '../launcher/types';
import type { ViewSection } from '../launcher/views';
import { cleanText, eventDays } from './events';
import { dayWords, timeWords } from './quickAdd';
import { type AgendaAccess, type AgendaEvent, wallOfDay } from './types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ---- Ids

/** The command that opens the Agenda, which can have a hotkey of its own. */
export const AGENDA_COMMAND = {
  id: 'command:agenda',
  title: 'Agenda',
  keywords: [
    'calendar',
    'events',
    'meetings',
    'next event',
    'next meeting',
    'join call',
    'schedule',
  ],
} as const;

/** The row for the next event, in main search and atop the Agenda. */
export const NEXT_EVENT_ID = 'agenda:next';
/** The row that asks for Calendar, where it isn't allowed. */
export const ALLOW_CALENDAR_ID = 'agenda:allow';
/** An event's row in a view: a number handed out for one show, never
 *  EventKit's own id. */
export const eventRowId = (n: number) => `agenda:e${String(n)}`;

const ROW_ID = /^agenda:(?:next|allow|allow-reminders|[a-z]\d{1,6})$/;

/** Whether an item id is one of the Agenda's, by its shape alone. */
export const isAgendaId = (itemId: string) => ROW_ID.test(itemId);

// ---- Countdown

/**
 * How long until an event starts, in a few words: "in 5 min", "in 1 h
 * 20 min", "in 3 days". Under way: "now" for its first minute, then
 * "started 4 min ago". Over: "ended".
 */
export function countdownWords(
  event: Pick<AgendaEvent, 'start' | 'end'>,
  now: number,
): string {
  if (now >= event.end && event.end > event.start) return 'ended';
  if (now >= event.start) {
    const since = Math.floor((now - event.start) / MINUTE);
    if (since < 1) return 'now';
    return `started ${spanWords(since)} ago`;
  }
  // Rounded up: an event a few seconds away is a minute away, never none.
  const minutes = Math.ceil((event.start - now) / MINUTE);
  if (minutes >= 24 * 60) {
    const days = Math.floor(minutes / (24 * 60));
    return days === 1 ? 'in 1 day' : `in ${String(days)} days`;
  }
  return `in ${spanWords(minutes)}`;
}

/** A span of whole minutes: "5 min", "1 h", "2 h 5 min". */
function spanWords(minutes: number): string {
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0
    ? `${String(hours)} h`
    : `${String(hours)} h ${String(rest)} min`;
}

/** The first letter made a capital, for words that start a line. */
const capital = (text: string) =>
  text.length === 0 ? text : `${text[0].toUpperCase()}${text.slice(1)}`;

// ---- The menu bar

/** How far ahead the menu bar shows the next event: further off, it shows
 *  nothing, so a quiet day keeps a quiet menu bar. */
export const MENU_AHEAD_MS = 6 * HOUR;
/** The longest title the menu bar shows. */
export const MENU_TITLE = 24;

/** What the menu bar shows for the next event, "Standup · in 5 min", or
 *  null where there is none soon. */
export function menuBarLine(
  next: AgendaEvent | null,
  now: number,
): string | null {
  if (!next || next.start - now > MENU_AHEAD_MS) return null;
  return `${cleanText(next.title, MENU_TITLE)} · ${countdownWords(next, now)}`;
}

// ---- The one notification before an event

/** How many minutes before an event the notification may come. */
export const ALERT_MINUTES = [1, 2, 5, 10, 15] as const;
export type AlertMinutes = (typeof ALERT_MINUTES)[number];

/** What the person chose: the notification, and the menu bar line. */
export interface AlertSettings {
  v: 1;
  /** A notification before each event. Off until turned on. */
  on: boolean;
  minutes: AlertMinutes;
  /** The next event and its countdown in the menu bar. Off until turned
   *  on. */
  menuBar: boolean;
}

export const ALERT_DEFAULTS: AlertSettings = {
  v: 1,
  on: false,
  minutes: 1,
  menuBar: false,
};

const isMinutes = (value: unknown): value is AlertMinutes =>
  ALERT_MINUTES.includes(value as AlertMinutes);

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What is kept on disk, read leniently: anything that doesn't fit is the
 *  default, which is off. */
export function readAlertSettings(raw: unknown): AlertSettings {
  if (!isObject(raw)) return { ...ALERT_DEFAULTS };
  return {
    v: 1,
    on: raw.on === true,
    minutes: isMinutes(raw.minutes) ? raw.minutes : ALERT_DEFAULTS.minutes,
    menuBar: raw.menuBar === true,
  };
}

/** A change from a caller, checked strictly: only these fields, each of
 *  its type, and at least one. Null for anything else. */
export function checkAlertChange(
  raw: unknown,
): Partial<Omit<AlertSettings, 'v'>> | null {
  if (!isObject(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length === 0) return null;
  const change: Partial<Omit<AlertSettings, 'v'>> = {};
  for (const key of keys) {
    const value = raw[key];
    if (key === 'on' || key === 'menuBar') {
      if (typeof value !== 'boolean') return null;
      change[key] = value;
    } else if (key === 'minutes') {
      if (!isMinutes(value)) return null;
      change.minutes = value;
    } else {
      return null;
    }
  }
  return change;
}

/** How long after an event starts a notification missed (the Mac asleep,
 *  the core starting) still comes: later, it would only be in the way. */
export const LATE_ALERT_MS = MINUTE;

/** How long what was told is remembered after its event started. */
export const SENT_KEPT_MS = 2 * DAY;
/** The most remembered at once; the oldest are forgotten first. */
export const MOST_SENT = 1000;

/** An event that was told of, by a key made from its id and start. */
export interface SentAlert {
  key: string;
  start: number;
}

/**
 * The events a notification is due for now: timed, not declined, starting
 * within the minutes chosen (or started under a minute ago), and not told
 * of before. None while the notification is off.
 */
export function alertsDue(
  events: readonly AgendaEvent[],
  now: number,
  settings: AlertSettings,
  told: (event: AgendaEvent) => boolean,
): AgendaEvent[] {
  if (!settings.on) return [];
  const lead = settings.minutes * MINUTE;
  return events.filter(
    (event) =>
      !event.allDay &&
      !event.declined &&
      event.start - lead <= now &&
      now < event.start + LATE_ALERT_MS &&
      !told(event),
  );
}

/** What was told, without what is old enough to forget, newest last. */
export function keptSent(sent: readonly SentAlert[], now: number): SentAlert[] {
  const recent = sent.filter((one) => one.start >= now - SENT_KEPT_MS);
  return recent.slice(-MOST_SENT);
}

/** What is kept on disk of what was told, read leniently. */
export function readSent(raw: unknown): SentAlert[] {
  if (!Array.isArray(raw)) return [];
  const sent: SentAlert[] = [];
  for (const item of raw.slice(-MOST_SENT)) {
    if (!isObject(item)) continue;
    const { key, start } = item;
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) continue;
    if (!Number.isSafeInteger(start)) continue;
    sent.push({ key, start: start as number });
  }
  return sent;
}

/** The buttons of the notification: Join where there is a call. */
export const alertButtons = (event: AgendaEvent): string[] =>
  event.call ? ['Join', 'Record This Meeting'] : ['Record This Meeting'];

/** What the notification says: the event's title, and when, with the
 *  service its call is on or its place. */
export function alertWords(
  event: AgendaEvent,
  now: number,
): { title: string; body: string } {
  const where = event.call?.service ?? event.location;
  const when = capital(
    now < event.start ? `starts ${countdownWords(event, now)}` : 'starting now',
  );
  return {
    title: cleanText(event.title, 120),
    body: where ? `${when} · ${cleanText(where, 80)}` : when,
  };
}

// ---- Rows

/** What rows are written with. */
export interface RowContext {
  now: number;
  timeZone: string;
  locale?: string;
}

/** When an event is, on its row: "09:00–09:30", or "All Day". */
function timesOf(event: AgendaEvent, ctx: RowContext): string {
  if (event.allDay) return 'All Day';
  const start = timeWords(event.start, ctx.timeZone, ctx.locale);
  const end = timeWords(event.end, ctx.timeZone, ctx.locale);
  return `${start}–${end}`;
}

/** Whether an event can still be joined or recorded: timed, not declined,
 *  and not over. */
const stillOn = (event: AgendaEvent, now: number) =>
  !event.allDay && !event.declined && now < event.end;

/** What can be done to an event's row, the first being what ↵ does. */
export function eventActions(
  event: AgendaEvent,
  now: number,
): LauncherItem['actions'] {
  if (!stillOn(event, now)) return [];
  return event.call ? ['join-call', 'record-meeting'] : ['record-meeting'];
}

/** One event as a row. */
export function eventItem(
  event: AgendaEvent,
  id: string,
  ctx: RowContext,
): LauncherItem {
  const facts = [timesOf(event, ctx)];
  if (event.call) facts.push(event.call.service);
  else if (event.location) facts.push(event.location);
  if (event.declined) facts.push('Declined');
  const actions = eventActions(event, ctx.now);
  const soon =
    !event.allDay && event.end > ctx.now && event.start - ctx.now < DAY;
  return {
    id,
    source: 'agenda',
    title: event.title,
    subtitle: facts.join(' · '),
    ...(soon && { label: countdownWords(event, ctx.now) }),
    ...(actions[0] === 'join-call' && { enter: 'Join' }),
    actions,
  };
}

/** The row for the next event: its title, its countdown, and Join. */
export function nextEventItem(
  event: AgendaEvent,
  ctx: RowContext,
): LauncherItem {
  const item = eventItem(event, NEXT_EVENT_ID, ctx);
  return {
    ...item,
    subtitle: `Next Event · ${item.subtitle ?? ''}`,
    keywords: ['next event', 'next meeting', 'agenda', 'join'],
  };
}

/** What a face is told where Calendar can't be read. */
export function accessWords(access: AgendaAccess): {
  title: string;
  subtitle: string;
} {
  switch (access) {
    case 'not-asked':
      return {
        title: 'Allow Calendar',
        subtitle: 'Offlane shows your events only once you allow it',
      };
    case 'add-only':
      return {
        title: 'Allow Full Calendar Access',
        subtitle: 'Offlane can add events but not read them',
      };
    case 'denied':
      return {
        title: 'Calendar Not Allowed',
        subtitle:
          'Allow Offlane in System Settings › Privacy & Security › Calendars',
      };
    case 'restricted':
      return {
        title: 'Calendar Not Available',
        subtitle: 'This Mac’s settings keep Offlane from your calendars',
      };
    default:
      return {
        title: 'Calendar Not Available',
        subtitle: 'Calendars can’t be used on this Mac',
      };
  }
}

/** Where the person can allow Calendar from a row. */
const canAllow = (access: AgendaAccess) =>
  access === 'not-asked' || access === 'add-only' || access === 'denied';

/** The row that says Calendar can't be read, and offers to allow it. */
export function accessItem(access: AgendaAccess): LauncherItem {
  const { title, subtitle } = accessWords(access);
  return {
    id: ALLOW_CALENDAR_ID,
    source: 'agenda',
    title,
    subtitle,
    actions: canAllow(access) ? ['allow-calendar'] : [],
  };
}

/** What the Agenda view shows. */
export interface AgendaShown {
  access: AgendaAccess;
  events: readonly AgendaEvent[];
  next: AgendaEvent | null;
  /** The id each event's row is handed out under. */
  idOf: (event: AgendaEvent) => string;
  ctx: RowContext;
}

/**
 * The Agenda's rows: the next event first, then each day of the week that
 * has events, in order, under its name ("Today", "Tomorrow", "Wednesday").
 * Where Calendar can't be read, one row that says so. An event over
 * several days is on each.
 */
export function agendaSections(shown: AgendaShown): ViewSection[] {
  const { access, events, next, ctx } = shown;
  if (access !== 'allowed') return [{ items: [accessItem(access)] }];
  const sections: ViewSection[] = [];
  if (next) {
    sections.push({ title: 'Next', items: [nextEventItem(next, ctx)] });
  }
  const today = Math.floor(wallTime(ctx.now, ctx.timeZone) / DAY) * DAY;
  const byDay = new Map<string, AgendaEvent[]>();
  for (const event of events) {
    for (const day of eventDays(event, ctx.timeZone)) {
      // Days before today, from an event that began earlier, are left out.
      if (wallOfDay(day) < today) continue;
      const list = byDay.get(day) ?? [];
      list.push(event);
      byDay.set(day, list);
    }
  }
  for (const day of [...byDay.keys()].sort()) {
    sections.push({
      title: dayWords(wallOfDay(day), today),
      items: byDay
        .get(day)!
        .map((event) => eventItem(event, shown.idOf(event), ctx)),
    });
  }
  if (sections.length === 0) {
    sections.push({
      items: [
        {
          id: eventRowId(0),
          source: 'agenda',
          title: 'Nothing This Week',
          subtitle: 'No events in the calendars Offlane reads',
          actions: [],
        },
      ],
    });
  }
  return sections;
}

// ---- Main search

/** With nothing typed, the next event is offered when it is this close,
 *  or under way with a call to join. */
export const OFFER_AHEAD_MS = 15 * MINUTE;

/** Words that ask for the next event, matched from their start. */
const ASKING = ['next', 'agenda', 'meeting', 'join', 'event', 'call'];

/** How highly the next event ranks when asked for by name. */
const ASKED_SCORE = 1.2;

/**
 * The next event's row for main search: with nothing typed, only when it
 * is about to start; typed, when the words ask for it ("next", "join") or
 * begin its title. Empty otherwise.
 */
export function nextEventRow(
  next: AgendaEvent | null,
  text: string,
  ctx: RowContext,
): ScoredItem[] {
  if (!next) return [];
  const typed = text.trim().toLowerCase();
  if (typed === '') {
    const close = next.start - ctx.now <= OFFER_AHEAD_MS;
    return close ? [{ item: nextEventItem(next, ctx), score: 0 }] : [];
  }
  if (typed.length < 2) return [];
  const words = typed.split(/\s+/);
  const asked = words.every((word) =>
    ASKING.some((one) => one.startsWith(word)),
  );
  const titled = next.title.toLowerCase().startsWith(typed);
  return asked || titled
    ? [{ item: nextEventItem(next, ctx), score: ASKED_SCORE }]
    : [];
}
