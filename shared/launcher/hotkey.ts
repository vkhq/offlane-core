// The launcher's hotkey as Electron accelerator text ("Control+Alt+L"):
// which ones are allowed, how a keypress becomes one, and how one is shown
// ("⌃⌥L"). An item's may also be a modifier tapped twice ("Alt+Alt"). No Electron, Node or React imports, so the main process, the
// Settings page and the unit tests all load it.
import type { ComboShown } from '../tweaks/comboKey';

/** ⌥Space, until the person picks another. */
export const DEFAULT_HOTKEY = 'Alt+Space';

/** The fallback offered when ⌥Space is taken. */
export const FALLBACK_HOTKEY = 'Control+Alt+Space';

/** Modifiers, in the order an accelerator is written. */
const MODIFIERS = ['Command', 'Control', 'Alt', 'Shift'] as const;
type Modifier = (typeof MODIFIERS)[number];

/** Keys by KeyboardEvent.code, as accelerators name them. By code, not by
 *  the character typed, so a hotkey doesn't change with the keyboard
 *  layout or what ⌥ makes a key type. */
const KEYS_BY_CODE: Record<string, string> = {
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Return',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
};

const LETTER_OR_DIGIT = /^(Key([A-Z])|Digit([0-9]))$/;
const FUNCTION_KEY = /^F([1-9]|1[0-9]|2[0-4])$/;

/** Every key an accelerator may end in. */
const KEYS = new Set<string>([
  ...Object.values(KEYS_BY_CODE),
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
]);

/**
 * Whether `text` is a hotkey the launcher accepts: modifiers from Command,
 * Control, Alt and Shift, each once and in that order, then one key. It
 * needs ⌘, ⌃ or ⌥ (Shift alone would take that capital letter from every
 * app), except for a function key, which may stand alone.
 */
export function isValidAccelerator(text: unknown): text is string {
  if (typeof text !== 'string' || text.length > 64) return false;
  // "+" can't be a key here (it would be ambiguous): use "=" for that key.
  const parts = text.split('+');
  const key = parts.pop() ?? '';
  if (!KEYS.has(key)) return false;
  let last = -1;
  for (const part of parts) {
    const index = MODIFIERS.indexOf(part as Modifier);
    if (index <= last) return false; // unknown, repeated or out of order
    last = index;
  }
  const strong = parts.some((part) => part !== 'Shift');
  return strong || FUNCTION_KEY.test(key);
}

// ---- Double taps of a modifier

/** A modifier tapped twice quickly, alone, is a hotkey too: written as the
 *  modifier twice ("Alt+Alt"), shown as "⌥ ⌥". It can't be an accelerator,
 *  so the input monitor holds it rather than the screen. */
export type DoubleTap = `${Modifier}+${Modifier}`;

/** How quickly a double tap must be made: each tap let go of, and the
 *  second begun, within this many milliseconds. The input monitor holds it
 *  to the same window. */
export const DOUBLE_TAP_MS = 300;

/** Why a double tap isn't heard: Offlane hears it itself, which only
 *  Input Monitoring allows, so no other app can be the reason. */
export const DOUBLE_TAP_REFUSED = 'Offlane needs Input Monitoring to hear it';

/** The modifier a double tap is made of, or null for anything else. */
export function doubleTapOf(text: unknown): Modifier | null {
  if (typeof text !== 'string') return null;
  const [first, second, ...rest] = text.split('+');
  return rest.length === 0 &&
    first === second &&
    MODIFIERS.includes(first as Modifier)
    ? (first as Modifier)
    : null;
}

/** Whether `text` is a hotkey an item may have: an accelerator, or a
 *  double tap. */
export function isValidHotkey(text: unknown): text is string {
  return isValidAccelerator(text) || doubleTapOf(text) !== null;
}

/** The modifier each key of one is, by KeyboardEvent.code: the left and
 *  right ones alike. */
const MODIFIER_CODES: Record<string, Modifier> = {
  MetaLeft: 'Command',
  MetaRight: 'Command',
  ControlLeft: 'Control',
  ControlRight: 'Control',
  AltLeft: 'Alt',
  AltRight: 'Alt',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
};

/** A key going down or up, as the recorder is given it. */
export interface KeyStroke extends KeyPress {
  type: 'down' | 'up';
  /** When, in milliseconds, from any clock that only goes forward. */
  at: number;
  /** The key repeating as it is held. */
  repeat?: boolean;
}

/** Whether a modifier other than `mod` is held during a stroke. */
function othersHeld(stroke: KeyStroke, mod: Modifier): boolean {
  const held: Record<Modifier, boolean> = {
    Command: stroke.metaKey,
    Control: stroke.ctrlKey,
    Alt: stroke.altKey,
    Shift: stroke.shiftKey,
  };
  return MODIFIERS.some((other) => other !== mod && held[other]);
}

/**
 * Hears a double tap as a hotkey is recorded, by the same rules as the
 * input monitor: a modifier pressed alone and let go of within the window,
 * then pressed again within the window of letting go. Any other key, or
 * another modifier held with it, spoils it, so ⌥ held to type "å" is never
 * taken for one. No DOM, so the Settings page and the unit tests share it.
 */
export class DoubleTapRecorder {
  private mod: Modifier | null = null;
  private state: 'pressed' | 'released' = 'pressed';
  /** When it last went down, or up once released. */
  private since = 0;

  constructor(private readonly ms = DOUBLE_TAP_MS) {}

  /** Takes one stroke; the double tap it finishes, if it finishes one. */
  feed(stroke: KeyStroke): DoubleTap | null {
    const mod = MODIFIER_CODES[stroke.code];
    if (!mod) {
      // A key that isn't a modifier, going down or up, spoils it. Caps
      // Lock and Fn too, as they do in the monitor.
      this.reset();
      return null;
    }
    if (stroke.repeat) return null;
    if (othersHeld(stroke, mod)) {
      this.reset();
      return null;
    }
    if (stroke.type === 'down') {
      if (
        this.mod === mod &&
        this.state === 'released' &&
        stroke.at - this.since <= this.ms
      ) {
        this.reset();
        return `${mod}+${mod}`;
      }
      this.mod = mod;
      this.state = 'pressed';
      this.since = stroke.at;
      return null;
    }
    if (
      this.mod === mod &&
      this.state === 'pressed' &&
      stroke.at - this.since <= this.ms
    ) {
      this.state = 'released';
      this.since = stroke.at;
    } else {
      this.reset();
    }
    return null;
  }

  /** Forgets any tap begun: the recorder lost focus, say. */
  reset(): void {
    this.mod = null;
    this.state = 'pressed';
    this.since = 0;
  }
}

/** What a keydown needs, so this works without a DOM. */
export interface KeyPress {
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * The accelerator a keypress makes, or null: for a modifier on its own
 * (still being held), a key that can't be a hotkey, or a combination that
 * isn't allowed (see isValidAccelerator).
 */
export function acceleratorFromKey(press: KeyPress): string | null {
  const match = LETTER_OR_DIGIT.exec(press.code);
  const key = match
    ? (match[2] ?? match[3])
    : FUNCTION_KEY.test(press.code)
      ? press.code
      : KEYS_BY_CODE[press.code];
  if (!key) return null;
  const modifiers: Modifier[] = [];
  if (press.metaKey) modifiers.push('Command');
  if (press.ctrlKey) modifiers.push('Control');
  if (press.altKey) modifiers.push('Alt');
  if (press.shiftKey) modifiers.push('Shift');
  const accelerator = [...modifiers, key].join('+');
  return isValidAccelerator(accelerator) ? accelerator : null;
}

/** Symbols as macOS menus show them, in macOS's order: ⌃⌥⇧⌘. */
const SYMBOLS: Record<Modifier, string> = {
  Control: '⌃',
  Alt: '⌥',
  Shift: '⇧',
  Command: '⌘',
};
const SHOWN_ORDER: Modifier[] = ['Control', 'Alt', 'Shift', 'Command'];
const KEY_SYMBOLS: Record<string, string> = {
  Return: '↩',
  Backspace: '⌫',
  Delete: '⌦',
  Tab: '⇥',
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
};

/** How Combo Key's modifiers are shown in a hotkey. */
export const COMBO_SYMBOL = '✦';

/**
 * An accelerator as macOS shows a shortcut: "Control+Alt+L" → "⌃⌥L". While
 * Combo Key is on (`combo`), the modifiers it stands for are shown as one
 * ✦, as they are pressed with one key: "Control+Alt+Command+L" → "✦L",
 * with ⇧ before it where ⇧ isn't part of Combo Key but is held too.
 */
export function formatAccelerator(
  accelerator: string,
  combo?: ComboShown | null,
): string {
  // A double tap is the same symbol twice, apart, so it doesn't read as
  // one key held with another.
  const tapped = doubleTapOf(accelerator);
  if (tapped) return `${SYMBOLS[tapped]} ${SYMBOLS[tapped]}`;
  const parts = accelerator.split('+');
  const key = parts.pop() ?? '';
  const shown = KEY_SYMBOLS[key] ?? key;
  const held = SHOWN_ORDER.filter((modifier) => parts.includes(modifier));
  const comboHeld: Modifier[] = combo?.shift
    ? ['Control', 'Alt', 'Shift', 'Command']
    : ['Control', 'Alt', 'Command'];
  if (combo && comboHeld.every((modifier) => held.includes(modifier))) {
    const rest = held.filter((modifier) => !comboHeld.includes(modifier));
    return (
      rest.map((modifier) => SYMBOLS[modifier]).join('') + COMBO_SYMBOL + shown
    );
  }
  return held.map((modifier) => SYMBOLS[modifier]).join('') + shown;
}
