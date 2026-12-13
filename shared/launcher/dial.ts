// SPDX-License-Identifier: GPL-3.0-or-later
// A row drawn as a scale with stops (Don't Sleep's times): which keys move
// it, where they move it to, and which stop a run asks for. Decided here so
// that every face moves a dial alike, and the core checks what a face sends
// against the same rules. No Electron, Node or React imports, so the
// launcher page, the core and the unit tests all load it.
import type { KeyPress } from './moveKeys';
import type { Dial, DialStop, LauncherItem } from './types';

/** The most stops a dial has; a run naming a stop past this is refused. */
export const MAX_STOPS = 24;

/** Where the caret is in the search field, as a page's input has it. */
export interface FieldCaret {
  /** How long what is typed is. */
  length: number;
  selectionStart: number;
  selectionEnd: number;
}

/**
 * Which way a key press moves the selected row's dial: -1 for ←, 1 for →,
 * or null when the key keeps its meaning in the search field. The arrows
 * move the dial only while nothing in the field is selected and the caret
 * is at its end, so nothing after the phrase could need it; with ⌥, ⌘, ⇧
 * or ⌃ they are the field's.
 */
export function dialMoveOf(press: KeyPress, caret: FieldCaret): -1 | 1 | null {
  const { key, ctrlKey, metaKey, altKey, shiftKey } = press;
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return null;
  if (ctrlKey || metaKey || altKey || shiftKey) return null;
  const { length, selectionStart, selectionEnd } = caret;
  if (selectionStart !== selectionEnd || selectionEnd !== length) return null;
  return key === 'ArrowLeft' ? -1 : 1;
}

/** The stop a move goes to: one along, but never past either end. */
export function moveDial(dial: Dial, at: number, by: -1 | 1): number {
  const last = dial.stops.length - 1;
  if (last < 0) return 0;
  return Math.min(last, Math.max(0, at + by));
}

/**
 * A stop as a run request names it, from the face, which is untrusted:
 * undefined when none is named, the place when it could be one, and null
 * for anything else, which refuses the request.
 */
export function checkStop(stop: unknown): number | null | undefined {
  if (stop === undefined) return undefined;
  return Number.isSafeInteger(stop) &&
    (stop as number) >= 0 &&
    (stop as number) < MAX_STOPS
    ? (stop as number)
    : null;
}

/** The stop a run is for: the one named, or the dial's own; null when the
 *  dial has no stop there (it changed since the face drew it). */
export function stopOf(dial: Dial, stop?: number): DialStop | null {
  const at = stop ?? dial.at;
  return Number.isSafeInteger(at) && at >= 0 && at < dial.stops.length
    ? dial.stops[at]
    : null;
}

/** The terminal command a row stands for at a stop: the stop's own, or
 *  the row's. */
export function commandAt(
  item: Pick<LauncherItem, 'dial' | 'command'>,
  at: number,
): string | undefined {
  return (item.dial && stopOf(item.dial, at)?.command) ?? item.command;
}
