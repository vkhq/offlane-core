// SPDX-License-Identifier: GPL-3.0-or-later
// Characters by name while typing: `:` and two letters, typed in any app,
// show a short list of the characters that name finds, near the caret. ↑
// and ↓ move through it, ↵ or Tab puts the one selected in place of what
// was typed, and Esc, a space or a click closes it.
//
// What is decided here, as pure functions: when what was typed opens the
// list (never inside a link, nor after a digit, as in a time), the keys the
// input monitor keeps from the app while it shows, each step from one
// thing happening to what is shown, where the list goes, and how many
// presses of ⌫ take back what was typed. No Electron, Node or React
// imports.
import type {
  AppFilter,
  ButtonRule,
  InputMatch,
  RulesPart,
  SwallowRule,
  TypedWord,
  WordRule,
} from '../../input/rules';
import type { Effect } from '../effects';
import { eraseCount, TERMINAL_APPS } from '../expansions';
import type {
  OverlayItem,
  OverlayPlace,
  OverlayRect,
  OverlayView,
} from '../overlay';
import type { FormField, FormValues } from '../views';
import type { CharacterMatch } from './search';

/** The character a name begins with. */
export const NAME_LEAD = ':';

/** How many letters after the lead open the list. */
export const NAME_LETTERS = 2;

/** The most characters the list shows. */
export const NAMES_SHOWN = 8;

/** The overlay's id: there is only ever one list. */
export const NAMES_OVERLAY_ID = 'character-names';

// ---- Settings

export interface NameSettings {
  /** Whether it works in terminal apps too, where `:` and letters are
   *  often a command. */
  terminals: boolean;
}

export const NAME_OPTIONS: FormField[] = [
  {
    id: 'terminals',
    label: 'Also in Terminal Apps',
    kind: 'checkbox',
    value: false,
  },
];

export function readNameSettings(values: FormValues): NameSettings {
  return { terminals: values.terminals === true };
}

/** The apps it is off in, for the input monitor; none if it works in all. */
export function namesApps(settings: NameSettings): AppFilter | undefined {
  return settings.terminals ? undefined : { except: [...TERMINAL_APPS] };
}

// ---- When the list opens

/** Characters that may come just before the lead: an opening bracket or
 *  quote, as a name is often typed inside one. A space, or nothing at all,
 *  may too. */
const OPENERS = new Set(['(', '[', '{', '"', "'", '“', '‘', '«', '‹', '<']);

const LETTER = /^\p{L}$/u;

/**
 * Whether a word typed after the lead opens the list: it starts with two
 * letters, and the lead starts a word of its own. So not after a digit
 * (10:30), a letter (note:), other punctuation (std::) or inside a link,
 * where a colon is part of what is typed.
 */
export function opensNames(word: TypedWord): boolean {
  const letters = [...word.text];
  if (letters.length < NAME_LETTERS) return false;
  if (!letters.slice(0, NAME_LETTERS).every((c) => LETTER.test(c))) {
    return false;
  }
  const before = [...word.before];
  const last = before.at(-1);
  if (last !== undefined && !/\s/u.test(last) && !OPENERS.has(last)) {
    return false;
  }
  // What was typed since the last space: an address there is a link even
  // where the lead follows a bracket in it.
  const token = word.before.split(/\s/u).at(-1) ?? '';
  return !/:\/\/|^\W*www\./iu.test(token);
}

// ---- What the input monitor is given

/** Virtual key codes, which are the same in every layout. */
export const NAME_KEYS = {
  up: 126,
  down: 125,
  return: 36,
  enter: 76,
  tab: 48,
  escape: 53,
} as const;

export type NameKey = 'up' | 'down' | 'pick' | 'close';

/** Which key each rule's id stands for. */
const KEY_OF: Record<string, NameKey> = {
  up: 'up',
  down: 'down',
  return: 'pick',
  enter: 'pick',
  tab: 'pick',
  escape: 'close',
};

/** The id of the word the monitor follows. */
const WORD_ID = 'name';

/** The rules: the word after the lead, always, and while the list shows,
 *  its keys kept from the app and clicks watched, in the app it shows in.
 *  A key that picks or closes ends the word, so the next typed starts a
 *  new one. */
export function namesRules(
  settings: NameSettings,
  showingIn: string | null,
): RulesPart {
  const apps = namesApps(settings);
  const word: WordRule = {
    id: WORD_ID,
    lead: NAME_LEAD,
    ...(apps && { apps }),
  };
  if (showingIn === null) return { words: [word] };
  const only: AppFilter = { only: [showingIn] };
  const swallow: SwallowRule[] = Object.entries(NAME_KEYS).map(([id, key]) => {
    const forget = KEY_OF[id] === 'pick' || KEY_OF[id] === 'close';
    return { id, key, ...(forget && { forget }), apps: only };
  });
  // Any button, so that a click anywhere but the list closes it.
  const buttons: ButtonRule[] = [0, 1, 2].map((button) => ({
    id: `click-${button}`,
    button,
  }));
  return { words: [word], swallow, buttons };
}

/** What a match from the monitor means here; null for one that isn't its. */
export type NamesInput =
  | { type: 'word'; app: string; word: TypedWord | null }
  | { type: 'key'; app: string; key: NameKey }
  | { type: 'click'; point: { x: number; y: number } | null };

export function namesInputOf(match: InputMatch): NamesInput | null {
  if (match.kind === 'word' && match.id === WORD_ID) {
    return { type: 'word', app: match.app, word: match.word ?? null };
  }
  if (match.kind === 'down' && match.id in KEY_OF) {
    return { type: 'key', app: match.app, key: KEY_OF[match.id] };
  }
  if (match.kind === 'down' && /^click-\d$/.test(match.id)) {
    return { type: 'click', point: match.point ?? null };
  }
  return null;
}

// ---- From what happens to what is shown

/** The list as it shows: in which app, for which word, what it found, and
 *  which is selected. */
export interface NamesOpen {
  app: string;
  word: TypedWord;
  found: CharacterMatch[];
  selected: number;
}

export type NamesState = NamesOpen | null;

export type NamesEvent =
  | NamesInput
  /** A row of the list was pressed. */
  | { type: 'press'; index: number }
  /** Something else ends it: Secure Input, the tweak stopping. */
  | { type: 'cancel' };

export type NamesAction =
  | { type: 'show'; open: NamesOpen }
  | { type: 'hide' }
  /** Hides it and puts the character in place of what was typed. */
  | { type: 'pick'; app: string; word: TypedWord; character: string };

export interface NamesStep {
  state: NamesState;
  actions: NamesAction[];
}

/**
 * One step: what the list becomes after something happened, and what is
 * to be done about it. `find` gives the characters a name finds, best
 * first; the list never opens on none. `inList` says whether a point is on
 * the list, where a click is a press of a row, not one away from it.
 */
export function namesStep(
  state: NamesState,
  event: NamesEvent,
  find: (name: string) => CharacterMatch[],
  inList: (point: { x: number; y: number }) => boolean = () => false,
): NamesStep {
  const close = (): NamesStep => ({
    state: null,
    actions: state ? [{ type: 'hide' }] : [],
  });
  switch (event.type) {
    case 'word': {
      if (!event.word || !opensNames(event.word)) return close();
      const found = find(event.word.text).slice(0, NAMES_SHOWN);
      if (found.length === 0) return close();
      // The one selected stays selected while it is still found.
      const was = state?.app === event.app ? state.found[state.selected] : null;
      const kept = was
        ? found.findIndex((one) => one.character === was.character)
        : -1;
      const open: NamesOpen = {
        app: event.app,
        word: event.word,
        found,
        selected: Math.max(kept, 0),
      };
      return { state: open, actions: [{ type: 'show', open }] };
    }
    case 'key': {
      // A key from another app, or one kept after the list went: it was
      // kept from that app all the same, and nothing more is done.
      if (!state || state.app !== event.app) return close();
      if (event.key === 'close') return close();
      if (event.key === 'pick') return picked(state, state.selected);
      const count = state.found.length;
      const step = event.key === 'down' ? 1 : -1;
      const open = {
        ...state,
        selected: (state.selected + step + count) % count,
      };
      return { state: open, actions: [{ type: 'show', open }] };
    }
    case 'press':
      if (!state || !Number.isInteger(event.index)) return close();
      if (event.index < 0 || event.index >= state.found.length) {
        return { state, actions: [] };
      }
      return picked(state, event.index);
    case 'click':
      if (state && event.point && inList(event.point)) {
        return { state, actions: [] };
      }
      return close();
    case 'cancel':
      return close();
  }
}

function picked(state: NamesOpen, index: number): NamesStep {
  return {
    state: null,
    actions: [
      { type: 'hide' },
      {
        type: 'pick',
        app: state.app,
        word: state.word,
        character: state.found[index].character,
      },
    ],
  };
}

// ---- Putting the character in place

/** The character in place of the lead and the name typed after it: ⌫
 *  pressed once for each character a person sees, then the character
 *  pasted, and the clipboard put back. */
export function namesEffect(
  word: TypedWord,
  character: string,
): Extract<Effect, { kind: 'expand' }> {
  return {
    kind: 'expand',
    erase: eraseCount(`${NAME_LEAD}${word.text}`),
    content: { text: character },
  };
}

// ---- The list, and where it goes

/** The list's size: a row for each character, and a margin round them. */
export const NAMES_LIST = { width: 280, row: 28, margin: 6, gap: 4 } as const;

export function namesItems(found: readonly CharacterMatch[]): OverlayItem[] {
  return found.map((one, index) => ({
    id: rowId(index),
    title: one.character,
    detail: one.name,
  }));
}

const rowId = (index: number): string => `row-${index}`;

/** Which row an overlay's row id is; null for none. */
export function namesRowOf(itemId: string | null): number | null {
  const match = itemId === null ? null : /^row-(\d{1,2})$/.exec(itemId);
  return match ? Number(match[1]) : null;
}

/**
 * Where the list goes: just under the caret where the app says where that
 * is, else just under and right of the pointer. A frame of either, so a
 * click can be told to be on it or not; with neither, wherever the screen
 * puts one by the pointer.
 */
export function namesPlace(
  rows: number,
  caret: OverlayRect | null,
  pointer: { x: number; y: number } | null,
): OverlayPlace {
  const height = namesHeight(rows);
  const at = caret
    ? { x: caret.x, y: caret.y + caret.height + NAMES_LIST.gap }
    : pointer
      ? { x: pointer.x + NAMES_LIST.gap * 3, y: pointer.y + NAMES_LIST.gap * 3 }
      : null;
  if (!at) return { at: 'pointer' };
  return { frame: { ...at, width: NAMES_LIST.width, height } };
}

const namesHeight = (rows: number): number =>
  rows * NAMES_LIST.row + NAMES_LIST.margin * 2;

/** The same place with room for this many rows: a frame keeps its corner,
 *  so the list stays put as the name typed narrows it. */
export function namesResized(place: OverlayPlace, rows: number): OverlayPlace {
  if (!('frame' in place)) return place;
  return { frame: { ...place.frame, height: namesHeight(rows) } };
}

/** The list as an overlay: rows to pick from, that take clicks. */
export function namesOverlay(
  open: NamesOpen,
  place: OverlayPlace,
): OverlayView {
  return {
    type: 'overlay',
    id: NAMES_OVERLAY_ID,
    place,
    content: {
      kind: 'list',
      items: namesItems(open.found),
      selectedId: rowId(open.selected),
    },
    clickThrough: false,
  };
}

/** Whether a point is on a frame. */
export function inFrame(
  place: OverlayPlace,
  point: { x: number; y: number },
): boolean {
  if (!('frame' in place)) return false;
  const { x, y, width, height } = place.frame;
  return (
    point.x >= x && point.x < x + width && point.y >= y && point.y < y + height
  );
}

/** A caret's bounds as the native part gives them, if they are usable: a
 *  rect of finite numbers, of no negative size. An empty selection's is
 *  often zero wide, so that is kept as one point wide. */
export function caretRectOf(value: unknown): OverlayRect | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y, width, height } = value as Record<string, unknown>;
  for (const side of [x, y, width, height]) {
    if (typeof side !== 'number' || !Number.isFinite(side)) return null;
  }
  const rect = { x, y, width, height } as OverlayRect;
  if (rect.width < 0 || rect.height <= 0 || rect.height > 1000) return null;
  return { ...rect, width: Math.max(rect.width, 1) };
}
