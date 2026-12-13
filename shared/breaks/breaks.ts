// SPDX-License-Identifier: GPL-3.0-or-later
// Break nudges, apart from the clock and the Mac: what the person chose,
// how long they have been working, when a nudge is due, and its words.
// A stretch of work starts when the person comes back to the Mac and ends
// with any time away from it: no key or pointer used for a few minutes, as
// when it is locked, or a gap that long between looks, as when it slept or
// the core wasn't running. A nudge is only ever a gentle note, off until turned on,
// never shown in a call or a recording (the core holds it back for those),
// and Skip or Later is one click.
//
// Pure: no Electron, Node or React here.

export interface BreakSettings {
  v: 1;
  on: boolean;
  /** How long a stretch of work goes before a nudge. */
  workMinutes: number;
  /** How long Later waits; a nudge left unanswered waits as long. */
  laterMinutes: number;
}

export const BREAK_DEFAULTS: BreakSettings = {
  v: 1,
  on: false,
  workMinutes: 50,
  laterMinutes: 10,
};

export const BREAK_LIMITS = {
  workMinutes: { least: 15, most: 180 },
  laterMinutes: { least: 5, most: 60 },
} as const;

/** Time with no keys or pointer that counts as a break. */
export const AWAY_MS = 5 * 60 * 1000;
/** A nudge waits until the person is at the Mac: touched within this. */
export const PRESENT_MS = 60 * 1000;
/** How long a nudge held back for a call or a recording waits to look
 *  again. */
export const HELD_MS = 2 * 60 * 1000;
/** How often the clock is looked at while nudges are on. */
export const TICK_MS = 60 * 1000;

/** Why a nudge due now is held back. */
export type BreakHold = 'call' | 'recording';

const MINUTE = 60 * 1000;

const isWhole = (value: unknown, least: number, most: number) =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= least &&
  value <= most;

/** A change to the settings as sent, checked: only known fields of the
 *  right shape and within their limits, else null. */
export function checkBreakChange(
  raw: unknown,
): Partial<Omit<BreakSettings, 'v'>> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const given = raw as Record<string, unknown>;
  const known = ['on', 'workMinutes', 'laterMinutes'];
  if (Object.keys(given).some((key) => !known.includes(key))) return null;
  const change: Partial<Omit<BreakSettings, 'v'>> = {};
  if (given.on !== undefined) {
    if (typeof given.on !== 'boolean') return null;
    change.on = given.on;
  }
  for (const key of ['workMinutes', 'laterMinutes'] as const) {
    if (given[key] === undefined) continue;
    const { least, most } = BREAK_LIMITS[key];
    if (!isWhole(given[key], least, most)) return null;
    change[key] = given[key] as number;
  }
  return change;
}

/** The settings as kept on disk, read back: each field that doesn't fit
 *  is its default, so a damaged file leaves nudges off. */
export function readBreakSettings(raw: unknown): BreakSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...BREAK_DEFAULTS };
  }
  const given = raw as Record<string, unknown>;
  if (given.v !== 1) return { ...BREAK_DEFAULTS };
  const settings = { ...BREAK_DEFAULTS };
  if (typeof given.on === 'boolean') settings.on = given.on;
  for (const key of ['workMinutes', 'laterMinutes'] as const) {
    const { least, most } = BREAK_LIMITS[key];
    if (isWhole(given[key], least, most)) settings[key] = given[key] as number;
  }
  return settings;
}

/** Where the person is in a stretch of work. */
export interface BreakClock {
  /** When the stretch began; null while away from the Mac. */
  since: number | null;
  /** When the clock was last looked at; null before the first time. */
  seen: number | null;
  /** No nudge before this: after Later, a nudge, or one held back. */
  quietUntil: number | null;
}

export const NO_STRETCH: BreakClock = {
  since: null,
  seen: null,
  quietUntil: null,
};

/**
 * The clock looked at `now`, with the Mac idle for `idleMs`, and whether a
 * nudge is due. Idle for long enough, or a gap since the last look as long
 * (the Mac asleep, or the core not running), is a break: the stretch ends,
 * and the next starts when the person is back. A nudge is due once the
 * stretch is as long as chosen, nothing has quietened it, and the person
 * is at the Mac.
 */
export function lookAtClock(
  clock: BreakClock,
  now: number,
  idleMs: number,
  settings: BreakSettings,
): { clock: BreakClock; due: boolean } {
  if (!settings.on) return { clock: { ...NO_STRETCH }, due: false };
  const idle = Math.max(0, idleMs);
  const gap = clock.seen === null ? 0 : now - clock.seen;
  if (idle >= AWAY_MS) {
    // Away now: the stretch so far ends, and the next starts on return.
    return { clock: { since: null, seen: now, quietUntil: null }, due: false };
  }
  if (gap >= AWAY_MS || gap < 0) {
    // The Mac slept, the core wasn't running or the clock was set back:
    // that was a break, and the person is back now.
    const back = { since: now - idle, seen: now, quietUntil: null };
    return { clock: back, due: false };
  }
  const since = clock.since ?? now - idle;
  const next = { ...clock, since, seen: now };
  const due =
    now - since >= settings.workMinutes * MINUTE &&
    (next.quietUntil === null || now >= next.quietUntil) &&
    idle < PRESENT_MS;
  return { clock: next, due };
}

/** The clock once a nudge is shown: if it isn't answered, the next waits
 *  as long as Later would. */
export const nudged = (
  clock: BreakClock,
  now: number,
  settings: BreakSettings,
): BreakClock => ({
  ...clock,
  quietUntil: now + settings.laterMinutes * MINUTE,
});

/** The clock once a due nudge is held back, to look again a little later. */
export const heldBack = (clock: BreakClock, now: number): BreakClock => ({
  ...clock,
  quietUntil: now + HELD_MS,
});

/** Later: the same stretch goes on, with a nudge again after a while. */
export const later = nudged;

/** Skip: no break this time, and a new stretch starts now. */
export const skipped = (clock: BreakClock, now: number): BreakClock => ({
  since: now,
  seen: clock.seen ?? now,
  quietUntil: null,
});

/** How long the person has worked, in words: "50 minutes", "1 hour",
 *  "1 hour 20 minutes". */
export function workedFor(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const part = (count: number, word: string) =>
    `${count} ${word}${count === 1 ? '' : 's'}`;
  if (hours === 0) return part(rest, 'minute');
  if (rest === 0) return part(hours, 'hour');
  return `${part(hours, 'hour')} ${part(rest, 'minute')}`;
}

/** The buttons of a nudge, in order. */
export const NUDGE_BUTTONS = ['Later', 'Skip'] as const;

/** What a nudge says, after `ms` of work. */
export function nudgeWords(ms: number): { title: string; body: string } {
  return {
    title: 'Time for a Break',
    body: `You’ve been working for ${workedFor(ms)}. A few minutes away from the screen helps.`,
  };
}
