// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda's shapes: whether Offlane may use the person's calendars,
// the calendars there are, an event as the Mac helper reads it from
// EventKit, and an event as a face is given it. What an event says (its
// title, place, notes and link) was written by whoever sent the
// invitation, so none of it is trusted: the helper cuts it short, and the
// core cleans it and finds a call link only by a table of known hosts
// (./callLinks.ts) before a face sees any of it.
//
// Pure: no Electron, Node or React here.

/** Whether macOS lets Offlane use the person's calendars: to read and add
 *  events, only to add them, refused by the person, never asked, or kept
 *  from them by a profile. */
export type CalendarAccess =
  | 'allowed'
  | 'add-only'
  | 'denied'
  | 'not-asked'
  | 'restricted';

export const CALENDAR_ACCESS: readonly CalendarAccess[] = [
  'allowed',
  'add-only',
  'denied',
  'not-asked',
  'restricted',
];

/** As a face is told it: also `unavailable` where there is no helper to
 *  ask, as off a Mac. */
export type AgendaAccess = CalendarAccess | 'unavailable';

/** One of the person's calendars. Its colour is sRGB, as `#rrggbb`. */
export interface CalendarInfo {
  id: string;
  title: string;
  /** The account it belongs to: "iCloud", "On My Mac", an address. */
  account: string;
  colour: string | null;
  /** Whether events can be added to it. */
  writable: boolean;
}

/** The days an all-day event covers, as the Mac's own calendar reads
 *  them: the first, and the one after the last, each as `YYYY-MM-DD`. */
export interface EventDays {
  first: string;
  after: string;
}

/** An event as the helper reads it, one for each time it happens. Times
 *  are ms since 1970. */
export interface HelperEvent {
  /** EventKit's id for the event, shared by every time it repeats. */
  id: string;
  calendar: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  /** Null unless `allDay`. */
  days: EventDays | null;
  /** The zone the event was made in, where it has one. */
  timeZone: string | null;
  location: string;
  /** The event's own link; empty for none. */
  url: string;
  /** The https links in its notes, in order. The notes themselves never
   *  leave the helper. */
  links: string[];
  /** The person has said they won't go. */
  declined: boolean;
}

/** A video call an event can be joined by. */
export interface CallLink {
  /** Rebuilt from the parsed link, so it is exactly what was checked. */
  url: string;
  /** What the call is on, as its makers name it: "Zoom", "Google Meet". */
  service: string;
}

/** An event as a face is given it: its words cleaned, and its call link
 *  found. Faces show these words as text, never as markup. */
export interface AgendaEvent {
  /** One time the event happens: EventKit's id and when it starts. */
  id: string;
  calendar: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  days: EventDays | null;
  timeZone: string | null;
  location: string | null;
  call: CallLink | null;
  declined: boolean;
}

/** When an event to be added happens: between two moments, or on whole
 *  days of the Mac's own calendar. */
export type EventWhen =
  | { kind: 'timed'; start: number; end: number }
  | { kind: 'all-day'; day: string; days: number };

/** An event read from a typed sentence, before it is added. */
export interface EventDraft {
  title: string;
  location: string | null;
  when: EventWhen;
}

/** How far ahead the Agenda reads: a week from the start of today. */
export const AGENDA_DAYS = 7;
/** The widest span the helper is asked to read, in ms. */
export const MAX_READ_SPAN_MS = 31 * 86_400_000;
/** The most days an all-day event added may last. */
export const MAX_ADD_DAYS = 31;

/** Limits on what the helper sends and is sent, in UTF-16 units as
 *  JavaScript counts them. The helper cuts what it reads to a little less. */
export const AGENDA_LIMITS = {
  id: 256,
  title: 600,
  account: 600,
  location: 600,
  link: 2048,
  links: 8,
  timeZone: 64,
  calendars: 500,
  events: 2000,
  /** What a person types for one event. */
  sentence: 500,
} as const;

/** The longest a title or place is once cleaned for a face. */
export const SHOWN_TITLE = 200;
export const SHOWN_LOCATION = 300;

const DAY_TEXT = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `text` is a day that there is, as `YYYY-MM-DD`. */
export function isDayText(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  const match = DAY_TEXT.exec(text);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const at = new Date(Date.UTC(year, month - 1, day));
  return (
    year >= 1900 &&
    at.getUTCFullYear() === year &&
    at.getUTCMonth() === month - 1 &&
    at.getUTCDate() === day
  );
}

/** A day as `YYYY-MM-DD`, from a wall time's ms (as ../launcher/clock.ts
 *  counts them). */
export function dayText(wall: number): string {
  return new Date(wall).toISOString().slice(0, 10);
}

/** A `YYYY-MM-DD` day as a wall time's ms. */
export function wallOfDay(text: string): number {
  return Date.parse(`${text}T00:00:00Z`);
}
