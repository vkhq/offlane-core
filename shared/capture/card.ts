// SPDX-License-Identifier: GPL-3.0-or-later
// The capture card: a small card in a corner of the screen after each
// capture, to drag it into any app, copy it, save it, mark it up, copy the
// text in it, pin it over other windows, or send it to a tool or a recipe.
// Several stack, newest first. Each leaves 8 seconds after it came, unless
// the pointer or the keyboard is on it; it then stays until they leave it,
// and goes 8 seconds after. A card sent to a tool or a recipe stays until
// it is closed, so the capture can still be deleted once it has been used,
// and says where it went. A pinned picture stays until it is unpinned.
//
// The rules of the stack, what each action does to it, which card the
// keyboard reaches and what each key does are decided here; the core keeps
// the stack (src/capture/card.ts) and a face draws it, by the captures'
// ids alone.
//
// Pure: no Electron, Node or React here.
import { undoNote } from '../launcher/undo';
import type { SaveTo, SaveWhy } from '../saveTargets';
import type { Capture } from './types';

/** Told to those holding the launcher scope each time the cards change,
 *  with the cards and pins as a face draws them. */
export const CARDS_TOPIC = 'capture:cards';

/** The tool a card's Mark Up opens. */
export const MARK_UP_TOOL = 'mark-up-image';

/** How long a card stays when nothing is on it. */
export const CARD_MS = 8_000;

/** The most cards stacked at once; one more takes the place of the oldest
 *  that nothing is on. */
export const MAX_CARDS = 4;

/** The most pictures pinned at once. */
export const MAX_PINS = 8;

/**
 * Where a card's capture was sent: held in the launcher for a tool, or run
 * through a recipe, with the run it started once it has (a recipe asking
 * its options first starts none until they are given, and a capture held
 * starts none until a tool is chosen for it). `job` is the launcher's id
 * for the run, or for one started elsewhere on the capture (a tool's page
 * in the app, say), the tool queue's job or the recipe runner's run. A run
 * of one tool names it.
 * Once that run has ended, `outcome` says how, with the names of the files
 * it saved (never their folder), where they were saved and why where every
 * one shares that, and the line the launcher says of it. `undone` says
 * Undo has since moved what it saved to the Trash, as `note` then says. A
 * newer run on the capture takes the place of an older one's. Each field
 * past `to` is optional, so a face that doesn't know it passes it over.
 */
export type CardSent = {
  to: 'tool' | 'recipe';
  tool?: { id: string; title: string };
  job?: string;
  outcome?: 'done' | 'failed' | 'cancelled';
  results?: string[];
  savedTo?: SaveTo;
  savedWhy?: SaveWhy;
  note?: string;
  undone?: true;
};

/** A card, as a face draws it: the capture, whether the pointer or the
 *  keyboard is on it, and when it goes by itself (ms since 1970), or null
 *  while something is on it or once it was sent on. `sent` says where it
 *  was sent, for the face to show with its Close and Delete. */
export interface CaptureCard extends Capture {
  held: boolean;
  until: number | null;
  sent?: CardSent;
}

/** The cards, newest first; the pictures pinned, in the order they were
 *  pinned; the card the keyboard reaches, if any; and the card Tab moved
 *  the keyboard to, while it is still there. */
export interface CardStack {
  cards: CaptureCard[];
  pins: Capture[];
  keys: string | null;
  tabbed: string | null;
}

export const emptyStack = (): CardStack => ({
  cards: [],
  pins: [],
  keys: null,
  tabbed: null,
});

/** The card the keyboard reaches: the one Tab moved it to, while that is
 *  still there; else the newest something is on; else the newest. */
function withKeys(
  cards: CaptureCard[],
  pins: Capture[],
  tabbed: string | null,
): CardStack {
  const kept =
    tabbed !== null && cards.some(({ id }) => id === tabbed) ? tabbed : null;
  const keys =
    kept ?? cards.find(({ held }) => held)?.id ?? cards[0]?.id ?? null;
  return { cards, pins, keys, tabbed: kept };
}

const where = (stack: CardStack, id: string) => ({
  card: stack.cards.find((one) => one.id === id) ?? null,
  pin: stack.pins.find((one) => one.id === id) ?? null,
});

/**
 * A card for a capture just taken, on top of the stack. Past MAX_CARDS,
 * the oldest that nothing is on goes, or the oldest of all where something
 * is on every one. A capture that has a card or is pinned already is left
 * as it is. What goes is answered by id.
 */
export function addCard(
  stack: CardStack,
  capture: Capture,
  now: number,
): { stack: CardStack; dropped: string[] } {
  const { card, pin } = where(stack, capture.id);
  if (card || pin) return { stack, dropped: [] };
  const fresh: CaptureCard = {
    ...capture,
    held: false,
    until: now + CARD_MS,
  };
  const cards = [fresh, ...stack.cards];
  const dropped: string[] = [];
  while (cards.length > MAX_CARDS) {
    // From the oldest end: one nothing is on, or else the oldest.
    let at = cards.length - 1;
    for (let look = cards.length - 1; look > 0; look--) {
      if (!cards[look].held) {
        at = look;
        break;
      }
    }
    dropped.push(cards[at].id);
    cards.splice(at, 1);
  }
  return { stack: withKeys(cards, stack.pins, stack.tabbed), dropped };
}

/** The pointer or the keyboard came onto a card (`on`) or left it: on it,
 *  it stays; left, it goes CARD_MS later, unless it was sent on, when it
 *  stays until it is closed. A card that isn't there is no change. */
export function holdCard(
  stack: CardStack,
  id: string,
  on: boolean,
  now: number,
): CardStack {
  if (!where(stack, id).card) return stack;
  const cards = stack.cards.map((card) =>
    card.id !== id
      ? card
      : {
          ...card,
          held: on,
          until: on || card.sent ? null : now + CARD_MS,
        },
  );
  return withKeys(cards, stack.pins, stack.tabbed);
}

/** A card whose capture was sent on: it no longer goes by itself, so the
 *  person can still close it or delete the capture, and it says where the
 *  capture went. A card that isn't there, or a pin, is no change. */
export function sentCard(
  stack: CardStack,
  id: string,
  sent: CardSent,
): CardStack {
  if (!where(stack, id).card) return stack;
  const cards = stack.cards.map((card) =>
    card.id !== id ? card : { ...card, until: null, sent },
  );
  return withKeys(cards, stack.pins, stack.tabbed);
}

/** The cards whose time is up at `now` taken away, answered by id. */
export function dueCards(
  stack: CardStack,
  now: number,
): { stack: CardStack; gone: string[] } {
  const gone = stack.cards
    .filter(({ until }) => until !== null && until <= now)
    .map(({ id }) => id);
  if (gone.length === 0) return { stack, gone };
  const cards = stack.cards.filter(({ id }) => !gone.includes(id));
  return { stack: withKeys(cards, stack.pins, stack.tabbed), gone };
}

/** When the next card goes by itself; null while none will. */
export function nextDue(stack: CardStack): number | null {
  const times = stack.cards.flatMap(({ until }) =>
    until === null ? [] : [until],
  );
  return times.length === 0 ? null : Math.min(...times);
}

/** A capture's card and pin taken away: it left, or the capture went. */
export function dropCards(stack: CardStack, ids: readonly string[]): CardStack {
  const cards = stack.cards.filter(({ id }) => !ids.includes(id));
  const pins = stack.pins.filter(({ id }) => !ids.includes(id));
  if (
    cards.length === stack.cards.length &&
    pins.length === stack.pins.length
  ) {
    return stack;
  }
  return withKeys(cards, pins, stack.tabbed);
}

/** A card's picture pinned over other windows, in place of its card; null
 *  where MAX_PINS are pinned already. One pinned already stays as it is. */
export function pinCard(stack: CardStack, id: string): CardStack | null {
  const { card, pin } = where(stack, id);
  if (pin || !card) return stack;
  if (stack.pins.length >= MAX_PINS) return null;
  const { held: _held, until: _until, sent: _sent, ...capture } = card;
  return withKeys(
    stack.cards.filter((one) => one !== card),
    [...stack.pins, capture],
    stack.tabbed,
  );
}

/** The keyboard moved to the next card down the stack, or (`back`) up it,
 *  round to the other end. */
export function moveKeys(stack: CardStack, back = false): CardStack {
  const { cards } = stack;
  if (cards.length < 2) return stack;
  const at = Math.max(
    0,
    cards.findIndex(({ id }) => id === stack.keys),
  );
  const next = (at + (back ? cards.length - 1 : 1)) % cards.length;
  return withKeys(cards, stack.pins, cards[next].id);
}

// ---- What can be done

/** What can be done with a card or a pinned picture. */
export const CARD_ACTIONS = [
  /** Dragged into whatever app it is dropped on. */
  'drag',
  /** Put on the clipboard as a file, which apps paste as the picture. */
  'copy',
  /** Saved where the Mac saves screenshots, under a new name. */
  'save',
  /** Opened in Mark Up Image. */
  'markup',
  /** The text in it copied. */
  'text',
  /** Pinned over other windows, in place of its card. */
  'pin',
  /** No longer pinned: it goes. */
  'unpin',
  /** Held in the launcher, which shows with the tools for it. */
  'tool',
  /** Run through one of the person's recipes, named with it. */
  'recipe',
  /** Its card goes now; the capture is kept for seven days. */
  'close',
  /** The capture deleted, and its card or pin with it. */
  'delete',
] as const;

export type CardAction = (typeof CARD_ACTIONS)[number];

export const isCardAction = (value: unknown): value is CardAction =>
  (CARD_ACTIONS as readonly unknown[]).includes(value);

/** Whether an action can be done to a card, or to a pinned picture. */
export function offeredOn(action: CardAction, place: 'card' | 'pin'): boolean {
  if (place === 'card') return action !== 'unpin';
  return action !== 'pin' && action !== 'close';
}

/** Whether a card goes once the action is done: it has gone on somewhere,
 *  or the person is done with it. Copying, dragging and copying its text
 *  leave it, as the person may want it again. Sending it to a tool or a
 *  recipe leaves it too, and a pinned picture with it: they are the only
 *  place that offers Delete, and a capture used once may well be one the
 *  person wants gone (sentCard). */
export const LEAVES: Readonly<Record<CardAction, boolean>> = {
  drag: false,
  copy: false,
  save: true,
  markup: true,
  text: false,
  pin: true,
  unpin: true,
  tool: false,
  recipe: false,
  close: true,
  delete: true,
};

/** The keys of the card the keyboard reaches, and of a pinned picture in
 *  front, as a face shows them and sends them back as actions. Tab and
 *  ⇧Tab move between cards (moveKeys). */
export const CARD_KEYS: readonly { key: string; action: CardAction }[] = [
  { key: '⌘C', action: 'copy' },
  { key: '⌘S', action: 'save' },
  { key: '⌘E', action: 'markup' },
  { key: '⇧⌘C', action: 'text' },
  { key: '⌘P', action: 'pin' },
  { key: '⌘K', action: 'tool' },
  { key: '⌘⌫', action: 'delete' },
  { key: 'Esc', action: 'close' },
];

export const PIN_KEYS: readonly { key: string; action: CardAction }[] = [
  { key: '⌘C', action: 'copy' },
  { key: '⌘S', action: 'save' },
  { key: '⌘E', action: 'markup' },
  { key: '⇧⌘C', action: 'text' },
  { key: '⌘⌫', action: 'delete' },
  { key: 'Esc', action: 'unpin' },
];

/** What a key does on a card or a pinned picture; null for a key that
 *  does nothing there. */
export function actionOfKey(
  key: string,
  place: 'card' | 'pin',
): CardAction | null {
  const keys = place === 'card' ? CARD_KEYS : PIN_KEYS;
  return keys.find((one) => one.key === key)?.action ?? null;
}

// ---- Saving

/** A capture's name where it is saved or dragged to: when it was taken,
 *  by this Mac's clock, as "Capture 2026-12-13 at 14.05.32.png". Dots
 *  between the hours, as a colon can't be in a name in Finder. */
export function captureSaveName(at: number): string {
  const when = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  const day = `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())}`;
  const time = `${two(when.getHours())}.${two(when.getMinutes())}.${two(when.getSeconds())}`;
  return `Capture ${day} at ${time}.png`;
}

/** `name`, or the same with " 2", " 3" and on before its ending, whichever
 *  isn't taken: compared without regard to case, as the Mac's disk
 *  compares names. */
export function freeSaveName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((one) => one.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.');
  const title = dot > 0 ? name.slice(0, dot) : name;
  const ending = dot > 0 ? name.slice(dot) : '';
  for (let count = 2; ; count++) {
    const next = `${title} ${count}${ending}`;
    if (!used.has(next.toLowerCase())) return next;
  }
}

/** What the person is told of a card. Short, with no path or key. */
export const CARD_WORDS = {
  copied: 'Copied',
  textCopied: 'Text Copied',
  noText: 'No text found',
  textFailed: 'The text couldn’t be read',
  saved: (folder: string) => `Saved to ${folder}`,
  saveFailed: 'The capture couldn’t be saved',
  pinsFull: `At most ${MAX_PINS} pictures can be pinned`,
  notOffered: 'That isn’t offered',
  noRecipe: 'That recipe isn’t there any more',
  cancelled: 'Cancelled',
  /** What Undo did to what a card's run saved: all of it moved to the
   *  Trash, or some left, being changed since or, `theirs` of them,
   *  another run's too. */
  undone: (moved: number, left: number, theirs = 0) =>
    left === 0
      ? 'Undone: moved to the Trash'
      : `Undone: ${undoNote(moved, left, undefined, { count: theirs }).replace(/^Moved/, 'moved')}`,
} as const;
