// SPDX-License-Identifier: GPL-3.0-or-later
// Why Did My Mac Wake: each time the Mac woke in the last day, and why, from
// macOS's own power log (`pmset -g log`), which a person can read as
// themselves. macOS says why only roughly ("EC.LidOpen", "EC.ARPT"), so a
// reason is put in plain words only where it is plain what it means, and
// otherwise shown as macOS gives it: never a guess more exact than the log.
// No Electron, Node or React imports.
import { formatWall, wallTime } from '../launcher/clock';

export { PMSET_FILE } from './sleepHolders';
export const PMSET_LOG_ARGS = ['-g', 'log'] as const;
/** Reading the whole log takes seconds and many megabytes. */
export const WAKES_LIMIT_MS = 30_000;
export const WAKES_MAX_BYTES = 96 * 1024 * 1024;
/** How far back is looked, and the most wakes listed. */
export const WAKES_SINCE_MS = 24 * 3_600_000;
export const MAX_WAKES = 60;

/** One time the Mac woke. */
export interface Wake {
  /** When, in milliseconds since 1970. */
  at: number;
  /** It woke fully, screen and all; otherwise only briefly, in the dark,
   *  for macOS's own work. */
  full: boolean;
  /** Why, as macOS put it: "EC.LidOpen/Lid Open". */
  cause: string;
  /** How long a brief wake lasted, where the log says. */
  seconds?: number;
}

/** A line of the log: its time, with its offset, its kind and its words. */
const LINE =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (Wake|DarkWake) *\t(.*)$/;

/**
 * The wakes in the log since `since`, newest first, at most MAX_WAKES. A
 * line of any other kind (Sleep, Assertions…) is passed over, as is any
 * line not laid out as expected.
 */
export function readWakes(text: string, since: number): Wake[] {
  const wakes: Wake[] = [];
  for (const line of text.split('\n')) {
    // Only the lines that could be a wake are looked at closely.
    if (!line.includes('Wake')) continue;
    const found = LINE.exec(line.replace(/\r$/, ''));
    if (!found) continue;
    const [, y, mo, d, h, mi, s, sign, oh, om, kind, rest] = found;
    const offset = (sign === '-' ? -1 : 1) * (Number(oh) * 60 + Number(om));
    const at = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) - offset * 60_000;
    if (!Number.isFinite(at) || at < since) continue;
    const [details = '', duration = ''] = rest.split('\t');
    const cause = /\bdue to (.*?)(?:\s+Using (?:AC|BATT|Batt)\b.*)?$/i
      .exec(details)?.[1]
      ?.trim();
    const seconds = /^\s*(\d+) secs?\s*$/.exec(duration)?.[1];
    wakes.push({
      at,
      // "DarkWake to FullWake" is a full wake.
      full: kind === 'Wake' || /\bto FullWake\b/i.test(details),
      cause: cause ?? '',
      ...(seconds !== undefined && { seconds: Number(seconds) }),
    });
  }
  return wakes.sort((a, b) => b.at - a.at).slice(0, MAX_WAKES);
}

/** Why, in plain words where macOS's are plain, by the words in it. */
const REASONS: [RegExp, string][] = [
  [/lid ?open|\blid\b/i, 'The lid was opened'],
  [/power ?button|pwrbtn/i, 'The power button was pressed'],
  [
    /hid activity|useractivity|keyboard|mouse|trackpad/i,
    'A key, the mouse or the trackpad was used',
  ],
  [/acattach|ac attach/i, 'It was plugged in'],
  [/acdetach|ac detach/i, 'It was unplugged'],
  [/\barpt\b|wifi|wlan/i, 'Wi-Fi woke it'],
  [/bluetooth/i, 'Bluetooth woke it'],
  [/\brtc\b|maintenance|scheduled/i, 'macOS woke it to do its upkeep'],
  [/\busb\b/i, 'A USB device woke it'],
];

/** A wake's reason as it is said: plain words, or macOS's own. */
export function wakeReason(cause: string): string {
  if (cause === '') return 'macOS didn’t say why';
  for (const [words, said] of REASONS) {
    if (words.test(cause)) return said;
  }
  const raw = cause.replace(/\/\s*$/, '');
  return `macOS says “${raw.length > 60 ? `${raw.slice(0, 59)}…` : raw}”`;
}

/** The wakes as rows, by day: each with its time, how it woke and why.
 *  Two in the same minute show their seconds, so no two look the same. */
export function wakeRows(
  wakes: readonly Wake[],
  now: number,
  timeZone: string,
  locale: string,
): { day: string; rows: { title: string; subtitle: string }[] }[] {
  const days: {
    key: number;
    day: string;
    rows: { title: string; subtitle: string }[];
  }[] = [];
  const today = Math.floor(wallTime(now, timeZone) / 86_400_000);
  const minutes = new Map<string, number>();
  const wallOf = wakes.map((wake) => wallTime(wake.at, timeZone));
  for (const wall of wallOf) {
    const minute = formatWall(wall, locale, {
      dateStyle: 'short',
      timeStyle: 'short',
    });
    minutes.set(minute, (minutes.get(minute) ?? 0) + 1);
  }
  for (const [at, wake] of wakes.entries()) {
    const wall = wallOf[at];
    const key = Math.floor(wall / 86_400_000);
    const minute = formatWall(wall, locale, {
      dateStyle: 'short',
      timeStyle: 'short',
    });
    const time = formatWall(wall, locale, {
      hour: '2-digit',
      minute: '2-digit',
      ...((minutes.get(minute) ?? 0) > 1 && { second: '2-digit' }),
    });
    let section = days.find((one) => one.key === key);
    if (!section) {
      const day =
        key === today
          ? 'Today'
          : key === today - 1
            ? 'Yesterday'
            : formatWall(wall, locale, {
                weekday: 'long',
                day: 'numeric',
                month: 'long',
              });
      section = { key, day, rows: [] };
      days.push(section);
    }
    const how = wake.full
      ? 'Woke up'
      : `Woke briefly, screen off${
          wake.seconds !== undefined ? `, for ${wake.seconds} s` : ''
        }`;
    section.rows.push({
      title: `${time} · ${wakeReason(wake.cause)}`,
      subtitle: how,
    });
  }
  return days.map(({ day, rows }) => ({ day, rows }));
}
