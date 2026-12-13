// SPDX-License-Identifier: GPL-3.0-or-later
// Don't Sleep's dial: its stops from a quarter of an hour to for ever, a
// time typed in the phrase put among them and chosen, and what each says:
// "For 2 Hours", "Until 13:35", and the terminal command it stands for.
// Pure: the time now, its zone and the locale are passed in, so main, the
// launcher page and the unit tests all work it out alike.
import { DAY, formatWall, momentOf, wallTime } from './clock';
import type { PhraseMatch } from './systemPhrases';
import type { Dial, DialStop } from './types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The dial's own stops: how long each keeps the Mac awake, null for until
 *  it is stopped. */
export const AWAKE_STOPS: readonly (number | null)[] = [
  15 * MINUTE,
  30 * MINUTE,
  HOUR,
  90 * MINUTE,
  2 * HOUR,
  4 * HOUR,
  8 * HOUR,
  null,
];

/** The stop chosen when nothing is said of how long. */
export const AWAKE_DEFAULT = 2 * HOUR;

/** What the dial is worked out from. */
export interface AwakeClock {
  now: number;
  timeZone: string;
  locale?: string;
}

/** The dial, and how long each of its stops keeps the Mac awake (null for
 *  until it is stopped), in the same order. */
export interface AwakeDial {
  dial: Dial;
  lengths: (number | null)[];
}

const plural = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? '' : 's'}`;

/** "15 Minutes", "1 Hour", "90 Minutes", "2 Hours 30 Minutes". */
export function awakeLength(ms: number): string {
  // Less than a minute left of a time of day is still said as one.
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (rest === 0) return plural(hours, 'Hour');
  if (minutes < 120) return plural(minutes, 'Minute');
  return `${plural(hours, 'Hour')} ${plural(rest, 'Minute')}`;
}

/** "15m", "1h", "90m", "2h30m": the label under the scale. */
function shortLength(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  if (minutes < 120) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** "13:35", as the Mac writes it; with the day, where it isn't today. */
function clockText(at: number, { now, timeZone, locale }: AwakeClock) {
  const wall = wallTime(at, timeZone);
  const sameDay =
    Math.floor(wall / DAY) === Math.floor(wallTime(now, timeZone) / DAY);
  return formatWall(wall, locale, {
    ...(!sameDay && { weekday: 'short' }),
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** The terminal command a stop stands for: the screen kept on too. */
export const awakeCommand = (ms: number | null): string =>
  ms === null ? 'caffeinate -di' : `caffeinate -di -t ${Math.round(ms / 1000)}`;

/** A stop for a length of time. */
function lengthStop(ms: number, clock: AwakeClock): DialStop {
  return {
    label: shortLength(ms),
    title: `For ${awakeLength(ms)}`,
    note: `Until ${clockText(clock.now + ms, clock)}`,
    command: awakeCommand(ms),
  };
}

const FOREVER: DialStop = {
  label: '∞',
  title: 'For Eternity',
  note: 'Until you stop it',
  command: awakeCommand(null),
};

/** How long until the clock next reads `minutes` after midnight: later
 *  today, or tomorrow if that has passed. */
export function untilClock(minutes: number, clock: AwakeClock): number {
  const wall = wallTime(clock.now, clock.timeZone);
  const today = Math.floor(wall / DAY) * DAY + minutes * MINUTE;
  const next = today > wall ? today : today + DAY;
  return momentOf(next, clock.timeZone) - clock.now;
}

/** How long a phrase asks to stay awake: a length, seconds, or until a
 *  time; undefined when it says nothing of it, null for until stopped. */
export function askedLength(
  match: Pick<PhraseMatch, 'blanks' | 'phrase'>,
  clock: AwakeClock,
): number | null | undefined {
  const { time, seconds, clock: at } = match.blanks;
  if (time !== undefined) return time;
  if (seconds !== undefined) return seconds * 1000;
  if (at !== undefined) return untilClock(at, clock);
  if (/forever|eternity/.test(match.phrase)) return null;
  return undefined;
}

/**
 * Don't Sleep's dial for a phrase: its own stops, with a time the phrase
 * holds put among them in order and chosen; otherwise two hours, or for
 * ever when that is what was asked. A time of day is said as one: "Until
 * 18:00", with how long that is beside it.
 */
export function awakeDial(
  match: Pick<PhraseMatch, 'blanks' | 'phrase'>,
  clock: AwakeClock,
): AwakeDial {
  const asked = askedLength(match, clock);
  const lengths: (number | null)[] = [...AWAKE_STOPS];
  // A time of its own goes among the stops, in order, unless one is it.
  if (typeof asked === 'number' && !lengths.includes(asked)) {
    const at = lengths.findIndex((ms) => ms === null || ms > asked);
    lengths.splice(at, 0, asked);
  }
  const chosen = asked === undefined ? AWAKE_DEFAULT : asked;
  const untilAt = match.blanks.clock;
  const stops = lengths.map((ms): DialStop => {
    if (ms === null) return FOREVER;
    const stop = lengthStop(ms, clock);
    // Asked for by the time it ends: said that way round.
    if (ms === asked && untilAt !== undefined) {
      const until = clockText(clock.now + ms, clock);
      return {
        ...stop,
        label: until,
        title: `Until ${until}`,
        note: `For ${awakeLength(ms)}`,
      };
    }
    return stop;
  });
  return { dial: { stops, at: lengths.indexOf(chosen) }, lengths };
}
