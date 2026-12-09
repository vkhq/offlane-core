// The launcher's hotkey as Electron accelerator text ("Control+Alt+L"):
// which ones are allowed, how a keypress becomes one, and how one is shown
// ("⌃⌥L"). No Electron, Node or React imports, so the main process, the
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
