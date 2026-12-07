// SPDX-License-Identifier: GPL-3.0-or-later
// The shortcuts macOS keeps for itself (System Settings › Keyboard ›
// Keyboard Shortcuts), read from its `com.apple.symbolichotkeys` settings:
// which keys each has, whether it is turned on, and what it is called. A
// hotkey of Offlane's that is one of these would never be heard, as macOS
// takes the keys first. No Electron, Node or React imports, so main and
// the unit tests load it.
import { isValidAccelerator } from './hotkey';
import type { PlistValue } from './plist';

/** One shortcut of macOS's that is turned on. */
export interface SystemHotkey {
  /** macOS's own number for it. */
  id: number;
  /** As accelerator text: "Command+Space". */
  accelerator: string;
  /** What System Settings calls it; a general name where that isn't known. */
  name: string;
}

// The modifier bits macOS writes, as NSEvent has them.
const SHIFT = 0x20000;
const CONTROL = 0x40000;
const OPTION = 0x80000;
const COMMAND = 0x100000;
const FN = 0x800000;

/** Keys by macOS's virtual key code, as accelerators name them. By code,
 *  not by character, as hotkeys are (see hotkey.ts). */
const KEYS_BY_CODE: Record<number, string> = {
  0: 'A',
  1: 'S',
  2: 'D',
  3: 'F',
  4: 'H',
  5: 'G',
  6: 'Z',
  7: 'X',
  8: 'C',
  9: 'V',
  11: 'B',
  12: 'Q',
  13: 'W',
  14: 'E',
  15: 'R',
  16: 'Y',
  17: 'T',
  18: '1',
  19: '2',
  20: '3',
  21: '4',
  22: '6',
  23: '5',
  24: '=',
  25: '9',
  26: '7',
  27: '-',
  28: '8',
  29: '0',
  30: ']',
  31: 'O',
  32: 'U',
  33: '[',
  34: 'I',
  35: 'P',
  36: 'Return',
  37: 'L',
  38: 'J',
  39: "'",
  40: 'K',
  41: ';',
  42: '\\',
  43: ',',
  44: '/',
  45: 'N',
  46: 'M',
  47: '.',
  48: 'Tab',
  49: 'Space',
  50: '`',
  51: 'Backspace',
  64: 'F17',
  79: 'F18',
  80: 'F19',
  90: 'F20',
  96: 'F5',
  97: 'F6',
  98: 'F7',
  99: 'F3',
  100: 'F8',
  101: 'F9',
  103: 'F11',
  105: 'F13',
  106: 'F16',
  107: 'F14',
  109: 'F10',
  111: 'F12',
  113: 'F15',
  115: 'Home',
  116: 'PageUp',
  117: 'Delete',
  118: 'F4',
  119: 'End',
  120: 'F2',
  121: 'PageDown',
  122: 'F1',
  123: 'Left',
  124: 'Right',
  125: 'Down',
  126: 'Up',
};

/** Keys macOS marks with fn whatever was pressed: the bit says nothing. */
const FN_KEYS = /^(?:F\d+|Home|End|PageUp|PageDown|Delete|Left|Right|Up|Down)$/;

/**
 * The accelerator for a key code and modifier bits, or null: for a key
 * that can't be a hotkey of Offlane's, or one held with fn, which no hotkey
 * of Offlane's can be.
 */
export function acceleratorFromSystem(
  keyCode: number,
  modifiers: number,
): string | null {
  const key = KEYS_BY_CODE[keyCode];
  if (!key) return null;
  if (modifiers & FN && !FN_KEYS.test(key)) return null;
  const parts: string[] = [];
  if (modifiers & COMMAND) parts.push('Command');
  if (modifiers & CONTROL) parts.push('Control');
  if (modifiers & OPTION) parts.push('Alt');
  if (modifiers & SHIFT) parts.push('Shift');
  const accelerator = [...parts, key].join('+');
  return isValidAccelerator(accelerator) ? accelerator : null;
}

/** What System Settings calls each, by macOS's number for it. */
const NAMES: Record<number, string> = {
  7: 'Move Focus to the Menu Bar',
  8: 'Move Focus to the Dock',
  9: 'Move Focus to the Active or Next Window',
  10: 'Move Focus to the Window Toolbar',
  11: 'Move Focus to the Floating Window',
  12: 'Turn Keyboard Access On or Off',
  13: 'Change the Way Tab Moves Focus',
  15: 'Turn Zoom On or Off',
  17: 'Zoom In',
  19: 'Zoom Out',
  21: 'Invert Colours',
  23: 'Turn Image Smoothing On or Off',
  25: 'Increase Contrast',
  26: 'Decrease Contrast',
  27: 'Move Focus to the Next Window',
  28: 'Save Picture of Screen as a File',
  29: 'Copy Picture of Screen to the Clipboard',
  30: 'Save Picture of Selected Area as a File',
  31: 'Copy Picture of Selected Area to the Clipboard',
  32: 'Mission Control',
  33: 'Application Windows',
  36: 'Show Desktop',
  51: 'Move Focus to the Window Drawer',
  52: 'Turn Dock Hiding On or Off',
  57: 'Move Focus to Status Menus',
  59: 'Turn VoiceOver On or Off',
  60: 'Select the Previous Input Source',
  61: 'Select the Next Input Source',
  64: 'Show Spotlight Search',
  65: 'Show Finder Search Window',
  79: 'Move Left a Space',
  81: 'Move Right a Space',
  98: 'Show Help Menu',
  118: 'Switch to Desktop 1',
  119: 'Switch to Desktop 2',
  120: 'Switch to Desktop 3',
  121: 'Switch to Desktop 4',
  160: 'Show Launchpad',
  162: 'Show Accessibility Controls',
  163: 'Show Notification Centre',
  175: 'Turn Do Not Disturb On or Off',
  184: 'Screenshot and Recording Options',
};

/** What an unnamed one is called. */
const UNNAMED = 'A macOS Shortcut';

/** The ones a Mac has turned on before anything is changed, which its
 *  settings may not list: [number, key code, modifier bits]. Not those for
 *  input sources, which only a Mac with more than one has turned on. */
const DEFAULTS: readonly (readonly [number, number, number])[] = [
  [7, 120, CONTROL | FN],
  [8, 99, CONTROL | FN],
  [9, 118, CONTROL | FN],
  [10, 96, CONTROL | FN],
  [11, 97, CONTROL | FN],
  [12, 122, CONTROL | FN],
  [13, 98, CONTROL | FN],
  [27, 50, COMMAND],
  [28, 20, COMMAND | SHIFT],
  [29, 20, COMMAND | CONTROL | SHIFT],
  [30, 21, COMMAND | SHIFT],
  [31, 21, COMMAND | CONTROL | SHIFT],
  [32, 126, CONTROL | FN],
  [33, 125, CONTROL | FN],
  [36, 103, FN],
  [52, 2, COMMAND | OPTION],
  [57, 100, CONTROL | FN],
  [59, 96, COMMAND | FN],
  [64, 49, COMMAND],
  [65, 49, COMMAND | OPTION],
  [79, 123, CONTROL | FN],
  [81, 124, CONTROL | FN],
  [98, 44, COMMAND | SHIFT],
  [162, 96, COMMAND | OPTION | FN],
  [184, 23, COMMAND | SHIFT],
];

const isDict = (value: unknown): value is Record<string, PlistValue> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A plist yes: true or 1. */
const yes = (value: unknown) => value === true || value === 1;

/**
 * The shortcuts macOS has turned on, from its symbolic hotkeys settings as
 * read (parsePlist): each one listed there and turned on, and each of a new
 * Mac's that isn't listed at all. Those turned off, those with keys no
 * hotkey of Offlane's could have, and anything misshapen are left out.
 * Null where the settings aren't what they should be, so nothing is known.
 */
export function systemHotkeys(plist: unknown): SystemHotkey[] | null {
  if (!isDict(plist)) return null;
  const listed = plist.AppleSymbolicHotKeys;
  if (!isDict(listed)) return null;
  const found = new Map<number, SystemHotkey>();
  const said = new Set<number>();
  for (const [key, entry] of Object.entries(listed)) {
    const id = Number(key);
    if (!Number.isSafeInteger(id) || id < 0) continue;
    if (!isDict(entry)) continue;
    // Listed: what it says stands, a new Mac's keys for it don't.
    said.add(id);
    if (!yes(entry.enabled) || !isDict(entry.value)) continue;
    const { parameters } = entry.value;
    if (!Array.isArray(parameters) || parameters.length < 3) continue;
    const [, keyCode, modifiers] = parameters;
    if (!Number.isSafeInteger(keyCode) || !Number.isSafeInteger(modifiers)) {
      continue;
    }
    const accelerator = acceleratorFromSystem(
      keyCode as number,
      modifiers as number,
    );
    if (accelerator) {
      found.set(id, { id, accelerator, name: NAMES[id] ?? UNNAMED });
    }
  }
  for (const [id, keyCode, modifiers] of DEFAULTS) {
    if (said.has(id)) continue;
    const accelerator = acceleratorFromSystem(keyCode, modifiers);
    if (accelerator) found.set(id, { id, accelerator, name: NAMES[id] });
  }
  return [...found.values()].sort((a, b) => a.id - b.id);
}

/** The shortcut of macOS's with these keys, if one has them: the named one
 *  first, where two do. */
export function systemUse(
  hotkeys: readonly SystemHotkey[],
  accelerator: string,
): SystemHotkey | null {
  const using = hotkeys.filter((one) => one.accelerator === accelerator);
  return using.find(({ name }) => name !== UNNAMED) ?? using[0] ?? null;
}
