// SPDX-License-Identifier: GPL-3.0-or-later
// How the launcher's panel behaves, as Settings › Launcher says: the display
// it shows on, how long it keeps its place while hidden, what Escape does,
// how large it is drawn, and whether it starts as the search field alone.
// Each is decided here, so every face behaves alike. No Electron, Node or
// React imports, so the launcher page, the core and the unit tests all load
// it.

// ---- The display it shows on

/** The display the panel shows on: the one with the pointer, the main one
 *  (the one with the menu bar), or the one with the front window. */
export const SHOW_ON = ['cursor', 'main', 'key-window'] as const;

export type ShowOn = (typeof SHOW_ON)[number];

export const isShowOn = (value: unknown): value is ShowOn =>
  (SHOW_ON as readonly unknown[]).includes(value);

export interface Point {
  x: number;
  y: number;
}

export interface Rect extends Point {
  width: number;
  height: number;
}

/** A display, as a face knows it. */
export interface Display {
  bounds: Rect;
  /** The main display: the one with the menu bar. */
  primary?: boolean;
}

/** Where things are as the panel is about to show. */
export interface ShowFacts {
  /** The pointer. */
  cursor: Point;
  /** The front app's front window, if it has one and it is known. */
  frontWindow?: Rect | null;
}

const holds = ({ x, y, width, height }: Rect, point: Point) =>
  point.x >= x && point.x < x + width && point.y >= y && point.y < y + height;

/** How far a point is from a display, squared; nothing inside it. */
function distance({ x, y, width, height }: Rect, point: Point): number {
  const dx = Math.max(x - point.x, 0, point.x - (x + width));
  const dy = Math.max(y - point.y, 0, point.y - (y + height));
  return dx * dx + dy * dy;
}

/** How much of a window is on a display. */
function overlap(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/**
 * The display the panel shows on, of those there are; null only with none.
 * The pointer's is the one it is in, or the nearest while it is between
 * two. The front window's is the one most of it is on; with no window
 * known, or one on no display, the pointer's is used, so the panel still
 * shows where the person is looking.
 */
export function displayFor<T extends Display>(
  showOn: ShowOn,
  displays: readonly T[],
  { cursor, frontWindow }: ShowFacts,
): T | null {
  if (displays.length === 0) return null;
  const main = displays.find(({ primary }) => primary) ?? displays[0];
  if (showOn === 'main') return main;
  if (showOn === 'key-window' && frontWindow) {
    let best: T | null = null;
    let most = 0;
    for (const display of displays) {
      const shared = overlap(display.bounds, frontWindow);
      if (shared > most) {
        best = display;
        most = shared;
      }
    }
    if (best) return best;
  }
  const inside = displays.find(({ bounds }) => holds(bounds, cursor));
  if (inside) return inside;
  return displays.reduce((nearest, display) =>
    distance(display.bounds, cursor) < distance(nearest.bounds, cursor)
      ? display
      : nearest,
  );
}

// ---- Keeping its place while hidden

/** How long after hiding the panel is back at main search with nothing
 *  typed, in seconds: at once, after a while, or never. */
export const RETURN_AFTER = [0, 30, 90, 'never'] as const;

export type ReturnAfter = (typeof RETURN_AFTER)[number];

export const isReturnAfter = (value: unknown): value is ReturnAfter =>
  (RETURN_AFTER as readonly unknown[]).includes(value);

/**
 * Whether a panel hidden for `hiddenMs` is back at main search as it shows
 * again: otherwise it shows what was typed, and the view it was in. A clock
 * that went backwards meanwhile counts as time having passed.
 */
export function returnsToSearch(after: ReturnAfter, hiddenMs: number): boolean {
  if (after === 'never') return false;
  if (after === 0) return true;
  return !(hiddenMs >= 0 && hiddenMs < after * 1000);
}

// ---- Escape

/** What Escape does with something typed: clears it first, and closes on
 *  the next press, or closes at once. */
export const ESCAPE_KEY = ['clear-first', 'close'] as const;

export type EscapeKey = (typeof ESCAPE_KEY)[number];

export const isEscapeKey = (value: unknown): value is EscapeKey =>
  (ESCAPE_KEY as readonly unknown[]).includes(value);

/** What the panel shows as Escape is pressed. */
export interface EscapeFacts {
  /** The ⌘K actions menu is open. */
  menuOpen?: boolean;
  /** How many views are open over main search. */
  views?: number;
  /** What is typed in the field Escape was pressed in. */
  query: string;
  /** Something is held: files, or a link. */
  held?: boolean;
}

/** What one press of Escape does. */
export type EscapeStep =
  /** Closes the actions menu, and nothing else. */
  | 'close-menu'
  /** Empties the field it was pressed in. */
  | 'clear'
  /** Goes back from the view on top. */
  | 'pop'
  /** Lets go of what is held. */
  | 'release'
  /** Hides the panel. */
  | 'hide';

/**
 * What a press of Escape does. The actions menu always closes first, and
 * with nothing typed Escape goes back one step at a time: out of a view,
 * then away from what is held, then the panel hides. With something typed
 * it is cleared first, unless Escape is set to close: then the panel hides
 * at once from main search, and a view is left at once.
 */
export function escapeDoes(setting: EscapeKey, facts: EscapeFacts): EscapeStep {
  if (facts.menuOpen) return 'close-menu';
  if (setting === 'clear-first' && facts.query !== '') return 'clear';
  if ((facts.views ?? 0) > 0) return 'pop';
  if (setting === 'close') return 'hide';
  return facts.held ? 'release' : 'hide';
}

// ---- Its size

/** How large the panel is drawn. */
export const INTERFACE_SIZES = ['small', 'default', 'large'] as const;

export type InterfaceSize = (typeof INTERFACE_SIZES)[number];

export const isInterfaceSize = (value: unknown): value is InterfaceSize =>
  (INTERFACE_SIZES as readonly unknown[]).includes(value);

/** The scale token each size stands for: every length a face draws the
 *  panel with is multiplied by it, its text and its own size alike. */
export const INTERFACE_SCALE: Record<InterfaceSize, number> = {
  small: 0.9,
  default: 1,
  large: 1.15,
};

/** A length at a size, in whole points: no row or icon lands between two. */
export const scaled = (length: number, size: InterfaceSize) =>
  Math.round(length * INTERFACE_SCALE[size]);

// ---- Slim start

/** What the panel has to show, as it decides whether to start slim. */
export interface SlimFacts {
  /** What is typed. */
  query: string;
  /** Something is held: what can be done with it is listed. */
  held?: boolean;
  /** How many views are open over main search. */
  views?: number;
  /** The first-run walkthrough is showing. */
  walkthrough?: boolean;
  /** A run ended since the panel last showed, or is still going: its row
   *  or card is to be seen. */
  runs?: boolean;
  /** Something has to be said: a permission refused, a note. */
  note?: boolean;
}

/**
 * Whether only the search field shows: Slim Start is on, nothing is typed,
 * and there is nothing the person has to see. Typing a character, even a
 * space, shows the rest; emptying the field hides it again.
 */
export function showsSlim(slimStart: boolean, facts: SlimFacts): boolean {
  if (!slimStart || facts.query !== '') return false;
  return !(
    facts.held ||
    (facts.views ?? 0) > 0 ||
    facts.walkthrough ||
    facts.runs ||
    facts.note
  );
}
