// SPDX-License-Identifier: GPL-3.0-or-later
// What is noted while the screen is recorded, so it can be made easier to
// follow afterwards: where the pointer is, each click, and each shortcut
// pressed. The Mac helper writes it as it records, a line each, to a file of
// its own beside the recording's parts; when the recording is kept, the core
// matches its times to the recording's own file and keeps the result beside
// it, as `<id>.events.json`, deleted with it.
//
// A shortcut is only ever a key pressed with Command, Control or Option
// held: never Shift alone, never a key on its own, and with Option alone
// never a letter, as that is how many are typed, so typed text is never
// noted. The helper notes none while a password field has the keyboard, and
// keys at all only where the person chose to show shortcuts before
// recording; and anything else it writes is dropped here.
//
// macOS's recorder can't pause, so a pause ends one part and a resume starts
// the next. The helper notes when each part began, on the Mac's own clock,
// and how long it lasted, so each time noted is matched to the joined file
// with the paused time taken out; what was noted while paused is dropped.
//
// Pure: no Electron, Node or React here.
import { MAX_PARTS } from './recording';
import { MAX_SCALE } from './types';

/** Whether shortcuts were noted: yes, not asked for, or asked for where
 *  macOS doesn't let Offlane listen to the keyboard. */
export type KeysNoted = 'on' | 'off' | 'refused';

/** The modifier keys, in the order a Mac writes them: ⌃⌥⇧⌘. */
export const MODIFIERS = ['control', 'option', 'shift', 'command'] as const;
export type Modifier = (typeof MODIFIERS)[number];

/** The keys the helper names rather than gives as a letter. */
export const NAMED_KEYS = [
  'return',
  'tab',
  'space',
  'delete',
  'forwardDelete',
  'escape',
  'left',
  'right',
  'up',
  'down',
  'home',
  'end',
  'pageUp',
  'pageDown',
  'f1',
  'f2',
  'f3',
  'f4',
  'f5',
  'f6',
  'f7',
  'f8',
  'f9',
  'f10',
  'f11',
  'f12',
] as const;

/** A recording's events, matched to its own file: times in seconds from its
 *  start, places in its pixels from its top left, and `scale` its pixels to
 *  a point of the screen, for what is drawn on it to be the screen's size.
 *  A click's button is 0 for the main one, 1 for the other and 2 for any
 *  more. */
export interface RecordingEvents {
  v: 1;
  width: number;
  height: number;
  scale: number;
  seconds: number;
  keys: KeysNoted;
  pointer: [t: number, x: number, y: number][];
  clicks: [t: number, x: number, y: number, button: number][];
  shortcuts: [t: number, modifiers: Modifier[], key: string][];
}

/** The most of a notes file read: hours of pointer, with room. */
export const MAX_NOTES_BYTES = 64 * 1024 ** 2;
/** The most of each kind kept, so a hostile file can't fill the memory. */
export const MAX_POINTER = 500_000;
export const MAX_CLICKS = 50_000;
export const MAX_SHORTCUTS = 50_000;

/** The file the helper notes in, beside the parts, by the recording's id. */
export const notesName = (id: string) => `${id}.notes`;
/** The file the events are kept in, beside the recording. */
export const eventsName = (id: string) => `${id}.events.json`;

const EVENTS = /^([0-9a-f-]{36})\.events\.json$/;
const NOTES = /^([0-9a-f-]{36})\.notes$/;

/** The recording a file in the capture folder holds the events or notes of,
 *  or null. */
export function eventsFileOf(
  name: string,
): { id: string; kind: 'events' | 'notes' } | null {
  const events = EVENTS.exec(name);
  if (events) return { id: events[1], kind: 'events' };
  const notes = NOTES.exec(name);
  return notes ? { id: notes[1], kind: 'notes' } : null;
}

// ---- The helper's notes

/** What the helper noted, read: the size of what was recorded in points,
 *  whether keys were noted, when each part began and how long it lasted on
 *  the Mac's clock, and the events in the order noted. */
export interface ReadNotes {
  width: number;
  height: number;
  keys: KeysNoted;
  parts: Map<number, { start: number; seconds: number | null }>;
  moves: [number, number, number][];
  clicks: [number, number, number, number][];
  shortcuts: [number, Modifier[], string][];
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** The furthest from what was recorded a place is believed, in points:
 *  the pointer may be on another display. */
const MAX_PLACE = 100_000;
const place = (value: unknown): value is number =>
  finite(value) && Math.abs(value) <= MAX_PLACE;

/** A key's modifiers, in the Mac's order, or null where they aren't a
 *  shortcut's: one of Command, Control or Option must be held. */
export function shortcutModifiers(raw: unknown): Modifier[] | null {
  if (!Array.isArray(raw) || raw.length > MODIFIERS.length) return null;
  if (!raw.every((one) => (MODIFIERS as readonly unknown[]).includes(one))) {
    return null;
  }
  const held = MODIFIERS.filter((one) => raw.includes(one));
  if (held.length !== raw.length) return null;
  const shortcut =
    held.includes('command') ||
    held.includes('control') ||
    held.includes('option');
  return shortcut ? held : null;
}

/** A key as noted: one the helper names, or one letter, figure or sign
 *  (never a space or control character). */
export function checkKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if ((NAMED_KEYS as readonly string[]).includes(raw)) return raw;
  const letters = [...raw];
  if (letters.length !== 1) return null;
  // Letters, marks, figures, punctuation and symbols only.
  if (!/^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(raw)) return null;
  // As a key's cap shows it, where that is still one letter.
  const capital = raw.toUpperCase();
  return [...capital].length === 1 ? capital : raw;
}

/**
 * A shortcut as noted, or null for what may be typing. Option is also how a
 * Mac types letters many languages need (ą, ł, é, or @ on a German
 * keyboard), so with Option and Shift alone only a key with a name of its
 * own, such as an arrow, is a shortcut.
 */
export function checkShortcut(
  held: unknown,
  pressed: unknown,
): [Modifier[], string] | null {
  const modifiers = shortcutModifiers(held);
  const key = checkKey(pressed);
  if (!modifiers || !key) return null;
  const named = (NAMED_KEYS as readonly string[]).includes(key);
  const typing =
    !named && !modifiers.includes('command') && !modifiers.includes('control');
  return typing ? null : [modifiers, key];
}

/**
 * Reads what the helper noted, a JSON object a line: what doesn't fit is
 * dropped, line by line, and a key without Command, Control or Option
 * never gets through. Null where it never said what was recorded.
 */
export function readNotes(text: string): ReadNotes | null {
  let begun: { width: number; height: number; keys: KeysNoted } | null = null;
  const parts = new Map<number, { start: number; seconds: number | null }>();
  const moves: ReadNotes['moves'] = [];
  const clicks: ReadNotes['clicks'] = [];
  const shortcuts: ReadNotes['shortcuts'] = [];
  for (const line of text.slice(0, MAX_NOTES_BYTES).split('\n')) {
    if (line === '') continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(raw)) continue;
    switch (raw.t) {
      case 'begin': {
        const { w, h, keys } = raw;
        if (begun || !finite(w) || !finite(h) || !(w > 0) || !(h > 0)) break;
        if (w > MAX_PLACE || h > MAX_PLACE) break;
        if (keys !== 'on' && keys !== 'off' && keys !== 'refused') break;
        begun = { width: w, height: h, keys };
        break;
      }
      case 'part': {
        const { n, at } = raw;
        if (!Number.isSafeInteger(n) || !finite(at)) break;
        if ((n as number) < 1 || (n as number) > MAX_PARTS) break;
        if (parts.has(n as number)) break;
        parts.set(n as number, { start: at, seconds: null });
        break;
      }
      case 'end': {
        const { n, s } = raw;
        const part = parts.get(n as number);
        if (!part || !finite(s) || s < 0) break;
        part.seconds ??= s;
        break;
      }
      case 'm': {
        const { at, x, y } = raw;
        if (moves.length >= MAX_POINTER) break;
        if (finite(at) && place(x) && place(y)) moves.push([at, x, y]);
        break;
      }
      case 'c': {
        const { at, x, y, b } = raw;
        if (clicks.length >= MAX_CLICKS) break;
        if (!finite(at) || !place(x) || !place(y)) break;
        if (b !== 0 && b !== 1 && b !== 2) break;
        clicks.push([at, x, y, b]);
        break;
      }
      case 'k': {
        const { at, m, k } = raw;
        if (shortcuts.length >= MAX_SHORTCUTS || !finite(at)) break;
        const shortcut = checkShortcut(m, k);
        if (shortcut) shortcuts.push([at, ...shortcut]);
        break;
      }
      default:
        break;
    }
  }
  if (!begun) return null;
  return { ...begun, parts, moves, clicks, shortcuts };
}

/** Rounded to a thousandth of a second, or a tenth of a pixel. */
const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;
const tenth = (pixels: number) => Math.round(pixels * 10) / 10;

/**
 * Where each part noted falls in a file made of `kept` (part numbers, in
 * order): its start on the Mac's clock, where it begins in the file, and
 * how long it lasts. A part with no start noted can't be matched, so it and
 * those after it are left out; one with no length is the last, and lasts to
 * the end of the file.
 */
export function partTimes(
  parts: ReadNotes['parts'],
  kept: readonly number[],
): { start: number; offset: number; seconds: number }[] {
  const times: { start: number; offset: number; seconds: number }[] = [];
  let offset = 0;
  for (const [index, number] of kept.entries()) {
    const part = parts.get(number);
    if (!part) break;
    const last = index === kept.length - 1;
    const seconds = part.seconds ?? (last ? Infinity : null);
    if (seconds === null) break;
    times.push({ start: part.start, offset, seconds });
    offset += seconds;
  }
  return times;
}

/** A time on the Mac's clock as a time in the file, or null where it fell
 *  while paused, or outside what was recorded. */
export function fileTime(
  times: readonly { start: number; offset: number; seconds: number }[],
  at: number,
  seconds: number,
): number | null {
  for (const part of times) {
    const into = at - part.start;
    if (into < 0 || into > part.seconds) continue;
    const t = part.offset + into;
    return t <= seconds ? ms(t) : null;
  }
  return null;
}

/**
 * The events of a file made of the parts `kept`, in order, of `width` by
 * `height` pixels and `seconds` long: each time matched to the file, paused
 * time taken out, and each place from the points noted to its pixels. Null
 * where nothing could be matched.
 */
export function eventsOf(
  notes: ReadNotes,
  kept: readonly number[],
  size: { width: number; height: number; seconds: number },
): RecordingEvents | null {
  const times = partTimes(notes.parts, kept);
  if (times.length === 0) return null;
  const { seconds } = size;
  if (!finite(seconds) || seconds <= 0) return null;
  const across = size.width / notes.width;
  const down = size.height / notes.height;
  const timed = <T extends [number, ...unknown[]]>(list: readonly T[]) =>
    list
      .map((item) => {
        const t = fileTime(times, item[0], seconds);
        return t === null ? null : ([t, ...item.slice(1)] as T);
      })
      .filter((item): item is T => item !== null)
      .sort((a, b) => a[0] - b[0]);
  return {
    v: 1,
    width: size.width,
    height: size.height,
    scale: Math.round(across * 1000) / 1000,
    seconds: ms(seconds),
    keys: notes.keys,
    pointer: timed(notes.moves).map(([t, x, y]) => [
      t,
      tenth(x * across),
      tenth(y * down),
    ]),
    clicks: timed(notes.clicks).map(([t, x, y, b]) => [
      t,
      tenth(x * across),
      tenth(y * down),
      b,
    ]),
    shortcuts: timed(notes.shortcuts),
  };
}

// ---- The events as kept

const MAX_SIDE = 32_768 * MAX_SCALE;
/** The longest a recording is believed to last, in seconds. */
const MAX_SECONDS = 4 * 60 * 60;

/** A recording's events as kept, each part checked: what doesn't fit is
 *  dropped, and null where the file isn't events at all. */
export function checkEvents(raw: unknown): RecordingEvents | null {
  if (!isObject(raw) || raw.v !== 1) return null;
  const { width, height, scale, seconds, keys } = raw;
  const side = (value: unknown): value is number =>
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= MAX_SIDE;
  if (!side(width) || !side(height)) return null;
  if (!finite(scale) || scale < 0.1 || scale > MAX_SCALE) return null;
  if (!finite(seconds) || seconds <= 0 || seconds > MAX_SECONDS) return null;
  if (keys !== 'on' && keys !== 'off' && keys !== 'refused') return null;
  const list = (value: unknown, most: number) =>
    (Array.isArray(value) ? value : []).slice(0, most);
  const when = (t: unknown): t is number => finite(t) && t >= 0 && t <= seconds;
  const events: RecordingEvents = {
    v: 1,
    width,
    height,
    scale,
    seconds,
    keys,
    pointer: [],
    clicks: [],
    shortcuts: [],
  };
  for (const item of list(raw.pointer, MAX_POINTER)) {
    if (!Array.isArray(item) || item.length !== 3) continue;
    const [t, x, y] = item as unknown[];
    if (when(t) && place(x) && place(y)) events.pointer.push([t, x, y]);
  }
  for (const item of list(raw.clicks, MAX_CLICKS)) {
    if (!Array.isArray(item) || item.length !== 4) continue;
    const [t, x, y, b] = item as unknown[];
    if (!when(t) || !place(x) || !place(y)) continue;
    if (b === 0 || b === 1 || b === 2) events.clicks.push([t, x, y, b]);
  }
  for (const item of list(raw.shortcuts, MAX_SHORTCUTS)) {
    if (!Array.isArray(item) || item.length !== 3) continue;
    const [t, m, k] = item as unknown[];
    const shortcut = checkShortcut(m, k);
    if (when(t) && shortcut) events.shortcuts.push([t, ...shortcut]);
  }
  const byTime = (a: [number, ...unknown[]], b: [number, ...unknown[]]) =>
    a[0] - b[0];
  events.pointer.sort(byTime);
  events.clicks.sort(byTime);
  events.shortcuts.sort(byTime);
  return events;
}

// ---- Shortcuts as a person reads them

const SYMBOLS: Record<Modifier, string> = {
  control: '⌃',
  option: '⌥',
  shift: '⇧',
  command: '⌘',
};

const KEY_WORDS: Record<(typeof NAMED_KEYS)[number], string> = {
  return: '↵',
  tab: '⇥',
  space: 'Space',
  delete: '⌫',
  forwardDelete: '⌦',
  escape: '⎋',
  left: '←',
  right: '→',
  up: '↑',
  down: '↓',
  home: 'Home',
  end: 'End',
  pageUp: 'Page Up',
  pageDown: 'Page Down',
  f1: 'F1',
  f2: 'F2',
  f3: 'F3',
  f4: 'F4',
  f5: 'F5',
  f6: 'F6',
  f7: 'F7',
  f8: 'F8',
  f9: 'F9',
  f10: 'F10',
  f11: 'F11',
  f12: 'F12',
};

/** A shortcut as a Mac writes it: "⌘⇧4", "⌃Space". */
export function shortcutLabel(modifiers: readonly Modifier[], key: string) {
  const word = (KEY_WORDS as Record<string, string>)[key] ?? key;
  return `${modifiers.map((one) => SYMBOLS[one]).join('')}${word}`;
}

/** The symbols a shortcut's label may hold that are drawn as shapes of
 *  their own, as the app's letters have none of them. */
export const DRAWN_SYMBOLS = [
  '⌃',
  '⌥',
  '⇧',
  '⌘',
  '↵',
  '⇥',
  '⌫',
  '⌦',
  '⎋',
  '←',
  '→',
  '↑',
  '↓',
] as const;
