// SPDX-License-Identifier: GPL-3.0-or-later
// Events as a face is given them, and the rules for which to show: the week
// the Agenda reads, the days each event falls on, and the next event. An
// event's words were written by someone else, so they are cleaned first:
// controls and the invisible marks that reorder or hide text are taken out,
// and they are cut short.
//
// Pure: no Electron, Node or React here.
import { DAY, momentOf, wallTime } from '../launcher/clock';
import { findCallLink } from './callLinks';
import {
  AGENDA_DAYS,
  type AgendaEvent,
  dayText,
  type HelperEvent,
  SHOWN_LOCATION,
  SHOWN_TITLE,
  wallOfDay,
} from './types';

/** What a title with no words is shown as. */
export const NO_TITLE = 'No Title';

// Controls, and the marks that change the order text is shown in or hide
// it: these can make an event look like something it isn't. The joiners
// that emoji and some scripts need are kept.
const UNSEEN =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufeff\ufff9-\ufffb]/g;

/** Text from an event, made safe to show on one line: unseen marks taken
 *  out, spaces run together, and cut to `most` characters with an
 *  ellipsis. */
export function cleanText(text: string, most: number): string {
  const plain = text.replace(UNSEEN, ' ').replace(/\s+/g, ' ').trim();
  const characters = Array.from(plain);
  if (characters.length <= most) return plain;
  return `${characters
    .slice(0, most - 1)
    .join('')
    .trimEnd()}…`;
}

/** An event as the helper read it, as a face is given it. */
export function agendaEventOf(raw: HelperEvent): AgendaEvent {
  const location = cleanText(raw.location, SHOWN_LOCATION);
  return {
    id: `${raw.id}@${raw.start}`,
    calendar: raw.calendar,
    title: cleanText(raw.title, SHOWN_TITLE) || NO_TITLE,
    start: raw.start,
    end: raw.end,
    allDay: raw.allDay,
    days: raw.allDay ? raw.days : null,
    timeZone: raw.timeZone,
    location: location || null,
    call: findCallLink(raw),
    declined: raw.declined,
  };
}

/** The order events are listed in: by when they start, an all-day event
 *  before a timed one starting with it, then by end and title. */
export function byStart(a: AgendaEvent, b: AgendaEvent): number {
  const allDayFirst = a.allDay === b.allDay ? 0 : a.allDay ? -1 : 1;
  return (
    a.start - b.start ||
    allDayFirst ||
    a.end - b.end ||
    a.title.localeCompare(b.title)
  );
}

/** The week the Agenda reads: from the start of today, where the Mac is,
 *  to the start of the day a week later. Clocks changing never shortens
 *  it, as days are counted on the wall. */
export function agendaWindow(
  now: number,
  timeZone: string,
): { from: number; to: number } {
  const today = Math.floor(wallTime(now, timeZone) / DAY) * DAY;
  return {
    from: momentOf(today, timeZone),
    to: momentOf(today + AGENDA_DAYS * DAY, timeZone),
  };
}

/**
 * The days an event falls on, as `YYYY-MM-DD` where the Mac is. An all-day
 * event is on the days its calendar says, wherever it was made; a timed
 * one on each day it is under way on the Mac's clock, so a call made in
 * another zone is on the day it happens here. One that ends at midnight
 * isn't on the day after.
 */
export function eventDays(event: AgendaEvent, timeZone: string): string[] {
  const days: string[] = [];
  if (event.allDay && event.days) {
    const after = wallOfDay(event.days.after);
    for (
      let day = wallOfDay(event.days.first);
      day < after && days.length < 400;
      day += DAY
    ) {
      days.push(dayText(day));
    }
    return days;
  }
  const first = Math.floor(wallTime(event.start, timeZone) / DAY) * DAY;
  const lastMoment = Math.max(event.start, event.end - 1);
  const last = Math.floor(wallTime(lastMoment, timeZone) / DAY) * DAY;
  for (let day = first; day <= last && days.length < 400; day += DAY) {
    days.push(dayText(day));
  }
  return days;
}

/** How long after it starts an event under way with a call is still the
 *  next one: people join late. */
export const LATE_JOIN_MS = 10 * 60_000;

/**
 * The next event: the first timed one still to start, unless one with a
 * call started within the last ten minutes and is still under way, which
 * comes first. All-day events, and those the person declined, are never
 * the next one.
 */
export function nextEvent(
  events: readonly AgendaEvent[],
  now: number,
): AgendaEvent | null {
  const timed = events.filter(
    (event) => !event.allDay && !event.declined && event.end > now,
  );
  const joining = timed
    .filter(
      (event) =>
        event.call !== null &&
        event.start <= now &&
        now - event.start <= LATE_JOIN_MS,
    )
    .sort(byStart);
  if (joining.length > 0) return joining[0];
  const coming = timed.filter((event) => event.start > now).sort(byStart);
  return coming[0] ?? null;
}
