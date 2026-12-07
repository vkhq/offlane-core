// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's extra keys for moving the selection: two sets of ⌃ keys a
// person may turn on or off, and the page keys, which always work. What a
// key press means is decided here, so every face moves alike. No Electron,
// Node or React imports, so the launcher page, the core and the unit tests
// all load it.

/** The sets of keys that move the selection, each on or off. */
export interface MoveKeys {
  /** ⌃N moves down and ⌃P moves up. */
  ctrlNP: boolean;
  /** ⌃J moves down and ⌃K moves up. */
  ctrlJK: boolean;
}

/** The names of the sets, in the order Settings lists them. */
export const MOVE_KEY_SETS = ['ctrlNP', 'ctrlJK'] as const;

export type MoveKeySet = (typeof MOVE_KEY_SETS)[number];

/** ⌃N and ⌃P are on to start with. ⌃J and ⌃K are off, because ⌃K deletes
 *  to the end of the line wherever text is typed on a Mac. */
export const DEFAULT_MOVE_KEYS: MoveKeys = { ctrlNP: true, ctrlJK: false };

/** Where a key moves the selection. */
export type Move = 'down' | 'up' | 'page-down' | 'page-up';

/** A key press, as a page's keyboard event has it. */
export interface KeyPress {
  /** The key's name: "n", "PageDown". */
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

/** What each set's keys do, by the letter pressed with ⌃. */
const SET_MOVES: Record<MoveKeySet, Record<string, Move>> = {
  ctrlNP: { n: 'down', p: 'up' },
  ctrlJK: { j: 'down', k: 'up' },
};

/** The page keys, which belong to no set. */
const PAGE_MOVES: Record<string, Move> = {
  PageDown: 'page-down',
  PageUp: 'page-up',
};

/**
 * Where a key press moves the selection, or null when it doesn't: the key
 * then keeps its own meaning, so ⌃K still deletes to the end of the line in
 * the search field while its set is off. A set's keys are ⌃ and the letter
 * alone; with ⌘, ⌥ or ⇧ as well they are some other key.
 */
export function moveOf(press: KeyPress, sets: MoveKeys): Move | null {
  const { key, ctrlKey, metaKey, altKey, shiftKey } = press;
  if (metaKey || altKey || shiftKey) return null;
  if (!ctrlKey) {
    return Object.hasOwn(PAGE_MOVES, key) ? PAGE_MOVES[key] : null;
  }
  // Caps Lock gives the capital, which is the same key.
  const letter = key.length === 1 ? key.toLowerCase() : key;
  for (const set of MOVE_KEY_SETS) {
    if (sets[set] && Object.hasOwn(SET_MOVES[set], letter)) {
      return SET_MOVES[set][letter];
    }
  }
  return null;
}

/** The keys of each set, as symbols, for a list of the launcher's keys. */
export const MOVE_KEY_LABELS: Record<
  MoveKeySet,
  { down: string[]; up: string[] }
> = {
  ctrlNP: { down: ['⌃', 'N'], up: ['⌃', 'P'] },
  ctrlJK: { down: ['⌃', 'J'], up: ['⌃', 'K'] },
};

/**
 * The sets as kept on disk, made safe to use: a set that isn't on or off is
 * as it starts. Never throws, so a bad file can't stop the launcher.
 */
export function readMoveKeys(read: unknown): MoveKeys {
  const kept = { ...DEFAULT_MOVE_KEYS };
  if (!read || typeof read !== 'object') return kept;
  const given = read as Record<string, unknown>;
  for (const set of MOVE_KEY_SETS) {
    const value = Object.hasOwn(given, set) ? given[set] : undefined;
    if (typeof value === 'boolean') kept[set] = value;
  }
  return kept;
}

/**
 * A change to the sets, from a client, which is untrusted: only sets there
 * are, each on or off. Throws for anything else, with nothing changed.
 */
export function checkMoveKeys(change: unknown): Partial<MoveKeys> {
  if (!change || typeof change !== 'object' || Array.isArray(change)) {
    throw new Error('moveKeys is not a change to the movement keys');
  }
  const checked: Partial<MoveKeys> = {};
  for (const [set, value] of Object.entries(change)) {
    if (!(MOVE_KEY_SETS as readonly string[]).includes(set)) {
      throw new Error('Not a set of movement keys');
    }
    if (typeof value !== 'boolean') {
      throw new Error(`moveKeys.${set} is not on or off`);
    }
    checked[set as MoveKeySet] = value;
  }
  return checked;
}
