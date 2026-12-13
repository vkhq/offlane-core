// SPDX-License-Identifier: GPL-3.0-or-later
// Hidden Switches: settings of macOS's that only Terminal reaches, as
// switches. Each is a fixed row of the table below, with its domain, its
// key, its type and what it does in plain words: what is typed only picks
// a row, and is never written. Only keys that have worked the same way on
// macOS 13 and every version since are here. The value a key had before
// Offlane first changed it is kept, "not set" included, so that Put It
// Back restores exactly that. Pure: what `defaults` printed is passed in,
// so all of it is tested on fixed texts. No Electron, Node or React.

/** Where `defaults` is. */
export const DEFAULTS_FILE = '/usr/bin/defaults';

/** A value's type, as `defaults` writes it. */
export type SwitchType = 'bool' | 'int' | 'float' | 'string';

/** A value as it is: its type and its text ("true", "0", "jpg"); null
 *  for a key that isn't set. */
export type SwitchValue = { type: SwitchType; text: string } | null;

/** What a key holds, read: a value, or one of a kind no switch writes (a
 *  list, a date), which is left alone. */
export type ReadValue = SwitchValue | 'other';

/** A program a switch restarts, for it to read the new value. */
export type SwitchRestart = 'Dock' | 'Finder' | 'SystemUIServer';

export interface HiddenSwitch {
  id: string;
  title: string;
  /** What it does, in a few plain words. */
  what: string;
  /** What the person may call it, in lower case: "dock delay". */
  words: readonly string[];
  domain: string;
  key: string;
  type: SwitchType;
  /** Its value while the switch is on, as `defaults` writes it. */
  on: string;
  /** The program restarted once it changes, which reads it as it starts. */
  restart?: SwitchRestart;
  /** When it takes effect, where that isn't at once. */
  after?: string;
}

const LOG_OUT = 'After you log out and in again';
const NEW_APPS = 'In apps opened after it changes';

export const HIDDEN_SWITCHES: readonly HiddenSwitch[] = [
  {
    id: 'dock-at-once',
    title: 'Show the Hidden Dock at Once',
    what: 'No wait before a hidden Dock slides in',
    words: ['dock delay', 'dock autohide delay', 'hidden dock delay'],
    domain: 'com.apple.dock',
    key: 'autohide-delay',
    type: 'float',
    on: '0',
    restart: 'Dock',
  },
  {
    id: 'dock-quick',
    title: 'Quicker Dock Sliding',
    what: 'A hidden Dock slides in and out faster',
    words: ['dock animation', 'dock speed'],
    domain: 'com.apple.dock',
    key: 'autohide-time-modifier',
    type: 'float',
    on: '0.2',
    restart: 'Dock',
  },
  {
    id: 'dock-open-only',
    title: 'Only Open Apps in the Dock',
    what: 'Apps kept in the Dock show only while open',
    words: ['dock open apps only', 'dock only open apps'],
    domain: 'com.apple.dock',
    key: 'static-only',
    type: 'bool',
    on: 'true',
    restart: 'Dock',
  },
  {
    id: 'dock-dim-hidden',
    title: 'Dim Hidden Apps in the Dock',
    what: 'An app hidden with ⌘H is shown faded',
    words: ['dim hidden apps', 'dock hidden apps'],
    domain: 'com.apple.dock',
    key: 'showhidden',
    type: 'bool',
    on: 'true',
    restart: 'Dock',
  },
  {
    id: 'finder-quit',
    title: 'Quit Finder from Its Menu',
    what: 'Adds Quit Finder, ⌘Q, to Finder’s menu',
    words: ['finder quit menu', 'quit finder menu'],
    domain: 'com.apple.finder',
    key: 'QuitMenuItem',
    type: 'bool',
    on: 'true',
    restart: 'Finder',
  },
  {
    id: 'finder-path',
    title: 'Full Path in Finder’s Title',
    what: 'A Finder window’s title shows where it is',
    words: ['finder full path', 'finder path in title'],
    domain: 'com.apple.finder',
    key: '_FXShowPosixPathInTitle',
    type: 'bool',
    on: 'true',
    restart: 'Finder',
  },
  {
    id: 'hold-to-repeat',
    title: 'Hold a Key to Repeat It',
    what: 'In place of the menu of accents',
    words: ['press and hold', 'hold to repeat', 'accent menu'],
    domain: 'NSGlobalDomain',
    key: 'ApplePressAndHoldEnabled',
    type: 'bool',
    on: 'false',
    after: NEW_APPS,
  },
  {
    id: 'key-repeat',
    title: 'Faster Key Repeat',
    what: 'Faster than Keyboard settings allow',
    words: ['key repeat', 'key repeat rate', 'faster key repeat'],
    domain: 'NSGlobalDomain',
    key: 'KeyRepeat',
    type: 'int',
    on: '1',
    after: LOG_OUT,
  },
  {
    id: 'shot-shadow',
    title: 'Window Screenshots Without Shadow',
    what: 'A window taken alone has no shadow round it',
    words: ['screenshot shadow', 'screenshots without shadow'],
    domain: 'com.apple.screencapture',
    key: 'disable-shadow',
    type: 'bool',
    on: 'true',
    restart: 'SystemUIServer',
  },
  {
    id: 'shot-jpeg',
    title: 'Screenshots as JPEG',
    what: 'Smaller files than PNG, for photos',
    words: ['screenshot format', 'screenshot jpeg', 'screenshot jpg'],
    domain: 'com.apple.screencapture',
    key: 'type',
    type: 'string',
    on: 'jpg',
    restart: 'SystemUIServer',
  },
  {
    id: 'no-ds-store',
    title: 'No .DS_Store Files on Network Disks',
    what: 'Finder leaves no files of its own on shared folders',
    words: ['ds_store', 'ds store', 'ds_store files'],
    domain: 'com.apple.desktopservices',
    key: 'DSDontWriteNetworkStores',
    type: 'bool',
    on: 'true',
    after: LOG_OUT,
  },
  {
    id: 'save-local',
    title: 'Save New Documents to This Mac',
    what: 'Save offers this Mac first, not iCloud',
    words: ['save to icloud', 'save to this mac', 'save locally'],
    domain: 'NSGlobalDomain',
    key: 'NSDocumentSaveNewDocumentsToCloud',
    type: 'bool',
    on: 'false',
    after: NEW_APPS,
  },
  {
    id: 'time-machine-disks',
    title: 'Don’t Offer New Disks for Time Machine',
    what: 'No question about backups each time a disk is plugged in',
    words: ['time machine new disks', 'time machine asks'],
    domain: 'com.apple.TimeMachine',
    key: 'DoNotOfferNewDisksForBackup',
    type: 'bool',
    on: 'true',
  },
];

/** The phrases that open the list as it is. */
export const SWITCHES_ANY = [
  'hidden switches',
  'hidden settings',
  'secret settings',
  'defaults write',
];

/** Every phrase Hidden Switches is found by. */
export const switchPhrases = (): string[] => [
  ...SWITCHES_ANY,
  ...HIDDEN_SWITCHES.flatMap(({ words }) => words),
];

/** The switch a phrase names, or null for one that names none. */
export const switchOf = (phrase: string): HiddenSwitch | null =>
  HIDDEN_SWITCHES.find(({ words }) => words.includes(phrase)) ?? null;

export const switchById = (id: unknown): HiddenSwitch | null =>
  HIDDEN_SWITCHES.find((one) => one.id === id) ?? null;

// ---- Reading what `defaults` prints

const TYPES: Record<string, SwitchType> = {
  boolean: 'bool',
  integer: 'int',
  float: 'float',
  string: 'string',
};

/** The longest text a string switch is read or written as. */
const MAX_TEXT = 256;

/**
 * What a key holds, from what `defaults read-type` and `defaults read`
 * printed and how each ended: null where it isn't set, `other` for a kind
 * no switch writes, or one that can't be read back exactly.
 */
export function readSwitchValue(
  readType: { stdout: string; code: number },
  read: { stdout: string; code: number } | null,
): ReadValue {
  // Not set: macOS says so, and ends with 1.
  if (readType.code !== 0) return null;
  const named = /^Type is (\w+)\s*$/.exec(readType.stdout.trim());
  const type = named ? TYPES[named[1]] : undefined;
  if (!type || !read || read.code !== 0) return 'other';
  // `defaults` ends what it prints with a line break, which isn't the
  // value's.
  const text = read.stdout.replace(/\n$/, '');
  const value = valueOf(type, text);
  return value ?? 'other';
}

/** A value of a type, as it is kept and written: a yes or no as "true" or
 *  "false"; null for text that isn't one. */
function valueOf(type: SwitchType, text: string): SwitchValue {
  switch (type) {
    case 'bool':
      if (/^(?:1|true|yes)$/i.test(text)) return { type, text: 'true' };
      if (/^(?:0|false|no)$/i.test(text)) return { type, text: 'false' };
      return null;
    case 'int':
      return /^-?\d{1,18}$/.test(text) ? { type, text } : null;
    case 'float':
      return /^-?\d{1,18}(?:\.\d{1,18})?$/.test(text) ? { type, text } : null;
    case 'string':
      return text.length <= MAX_TEXT && !/[\n\r\0]/.test(text)
        ? { type, text }
        : null;
  }
}

/** Whether two values are the same, as the Mac would act on them. */
export function sameValue(a: SwitchValue, b: SwitchValue): boolean {
  if (a === null || b === null) return a === b;
  if (a.type !== b.type) return false;
  return a.type === 'int' || a.type === 'float'
    ? Number(a.text) === Number(b.text)
    : a.text === b.text;
}

/** The value a switch has while it is on. */
export const onValue = (one: HiddenSwitch): SwitchValue => ({
  type: one.type,
  text: one.on,
});

/** Whether a switch is on, as the key holds it now. */
export const isOn = (one: HiddenSwitch, value: ReadValue): boolean =>
  value !== 'other' && sameValue(value, onValue(one));

/** The arguments that make a key hold a value, or remove it for "not
 *  set"; null for a value that isn't one. Each is an argument of its own,
 *  never a line for a shell. */
export function writeArgs(
  one: Pick<HiddenSwitch, 'domain' | 'key'>,
  value: SwitchValue,
): string[] | null {
  if (value === null) return ['delete', one.domain, one.key];
  const checked = valueOf(value.type, value.text);
  if (!checked) return null;
  return ['write', one.domain, one.key, `-${checked.type}`, checked.text];
}

/** The terminal command that turns a switch on, as the footer shows it. */
export const switchCommand = (one: HiddenSwitch): string =>
  ['defaults', ...(writeArgs(one, onValue(one)) ?? [])].join(' ');

// ---- What is kept

/** A key's value before Offlane first changed it. */
export interface KeptSwitch {
  id: string;
  /** Null: it wasn't set. */
  was: SwitchValue;
}

/** What was kept, as it can be trusted: only switches there are, once
 *  each, with values that can be written back. */
export function readKeptSwitches(read: unknown): KeptSwitch[] {
  if (!Array.isArray(read)) return [];
  const kept: KeptSwitch[] = [];
  for (const one of read as unknown[]) {
    if (!one || typeof one !== 'object') continue;
    const { id, was } = one as { id?: unknown; was?: unknown };
    if (!switchById(id) || kept.some((done) => done.id === id)) continue;
    if (was === null) {
      kept.push({ id: id as string, was: null });
      continue;
    }
    const { type, text } = (was ?? {}) as { type?: unknown; text?: unknown };
    if (
      typeof type !== 'string' ||
      !Object.values(TYPES).includes(type as SwitchType)
    ) {
      continue;
    }
    if (typeof text !== 'string') continue;
    const value = valueOf(type as SwitchType, text);
    if (value) kept.push({ id: id as string, was: value });
  }
  return kept;
}

/** What a switch's row offers: turning it on or off, and putting back
 *  what was there before, once it has been changed. */
export type SwitchMove = 'turn' | 'put-back';

/** A change worked out: the value to write, and what is kept after. */
export interface SwitchPlan {
  write: SwitchValue;
  /** What is kept of the value before, after this; null: nothing. */
  keep: KeptSwitch | null;
}

/**
 * What a move writes, from the key as it is now and what was kept of it
 * before Offlane first changed it. Turning it on keeps what was there; off
 * puts that back if it wasn't on, or else removes the key, so macOS's own
 * default holds. Once the key holds what was kept, nothing is kept. Null
 * for a move that can't be made: a key of a kind no switch writes, or
 * Put It Back with nothing kept.
 */
export function planSwitch(
  one: HiddenSwitch,
  now: ReadValue,
  kept: KeptSwitch | null,
  move: SwitchMove,
): SwitchPlan | null {
  if (now === 'other') return null;
  let write: SwitchValue;
  if (move === 'put-back') {
    if (!kept) return null;
    write = kept.was;
  } else if (!isOn(one, now)) {
    write = onValue(one);
  } else {
    write = kept && !isOn(one, kept.was) ? kept.was : null;
  }
  const before = kept ?? { id: one.id, was: now };
  return { write, keep: sameValue(before.was, write) ? null : before };
}

/** What a switch's row says of it now. */
export function switchState(
  one: HiddenSwitch,
  now: ReadValue,
  kept: KeptSwitch | null,
): { on: boolean; text: string; putBack: boolean } {
  if (now === 'other') {
    return { on: false, text: 'Set in another way', putBack: false };
  }
  const on = isOn(one, now);
  const putBack = kept !== null && !sameValue(kept.was, now);
  return { on, text: on ? 'On' : 'Off', putBack };
}
