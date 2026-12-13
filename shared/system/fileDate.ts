// SPDX-License-Identifier: GPL-3.0-or-later
// Change Its Date: sets when a file was last changed, to now or to a day
// typed, read by the launcher's own date reader ("25 dec", "yesterday",
// "2026-12-01"). A day typed keeps the time of day the file had, so only
// the day moves. Pure: no Electron, Node or React, so the core, the
// launcher page and the unit tests load it.
import { dateOf } from '../launcher/calc/time';
import { DAY, momentOf, wallTime } from '../launcher/clock';

/** Any day will do to see whether text names one: none of the shapes
 *  the reader takes depends on which day it is. */
const ANY_DAY = Date.UTC(2026, 0, 1);

/** A day typed, as the {date} blank reads it: the text, trimmed, where it
 *  names a day; null where it doesn't. */
export function readDay(text: string, locale?: string): string | null {
  const day = text.trim();
  if (day.length === 0 || day.length > 40) return null;
  return dateOf(day, ANY_DAY, locale, 'last') === null ? null : day;
}

/**
 * The moment a file is set to for a day typed: that day, which leans to
 * the past where the year isn't given, at the time of day the file had.
 * Null where the text names no day.
 */
export function momentOnDay(
  dayText: string,
  was: number,
  now: number,
  timeZone: string,
  locale?: string,
): number | null {
  const today = Math.floor(wallTime(now, timeZone) / DAY) * DAY;
  const day = dateOf(dayText, today, locale, 'last');
  if (day === null) return null;
  const wall = wallTime(was, timeZone);
  const timeOfDay = wall - Math.floor(wall / DAY) * DAY;
  return momentOf(day + timeOfDay, timeZone);
}

/** What the second press is asked for, naming both dates. */
export const dateAsk = (name: string, from: string, to: string): string =>
  `Press ↵ again to change ${name} from ${from} to ${to}`;
