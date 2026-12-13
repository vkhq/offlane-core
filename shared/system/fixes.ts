// SPDX-License-Identifier: GPL-3.0-or-later
// Fix Something: the parts of macOS that can be restarted when they are
// stuck, in a fixed table. Each is restarted by the program names here,
// and only these, as the person's own user, so no password is asked for;
// what is typed only ever picks a row of the table, and is never passed
// on. Sound, Bluetooth and the camera run as other users, so restarting
// them needs an administrator: their rows open the setting instead. How a
// restart went is told from the process numbers before and after. Quick
// Look's previews and the fonts' caches are refreshed by their own
// programs instead, also as the person's own user. Pure: no Electron, Node
// or React, so the unit tests load it.

/** What ends a part's programs by name: only the person's own. */
export const KILLALL_FILE = '/usr/bin/killall';

/** A program run to refresh a part, by its full path, with its
 *  arguments. */
export interface FixStep {
  file: string;
  args: readonly string[];
}

/** How long each step may take, and the most it may print. */
export const FIX_STEP_LIMIT_MS = 30_000;
export const FIX_STEP_MAX_BYTES = 256 * 1024;

/** One part of macOS that can be fixed from the launcher. */
export interface FixPart {
  id: string;
  /** Its name, as a row's title: "AirDrop". */
  title: string;
  /** Its name inside a sentence: "the Dock". */
  named: string;
  /** What the person may call it, in lower case: "air drop". */
  words: readonly string[];
  /** What restarting it does, in a few words. */
  what: string;
  /** The programs it is, by the names `killall` takes: ended as the
   *  person's own user, and started again by macOS. */
  programs?: readonly string[];
  /** Whether macOS starts it again at once, or only once it is next
   *  needed. */
  back?: 'at-once' | 'when-used';
  /** For a part that runs as another user: the setting opened in place of
   *  a restart. */
  setting?: string;
  /** For a part refreshed rather than restarted: the programs run, in
   *  turn, and what is said once they have. */
  refresh?: readonly FixStep[];
  refreshed?: string;
  /** Phrases it is also found by, in lower case. */
  also?: readonly string[];
}

/** Privacy & Security's camera list, where an app is let use the camera
 *  again. */
const CAMERA_SETTING =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera';

export const FIX_PARTS: readonly FixPart[] = [
  {
    id: 'finder',
    title: 'Finder',
    named: 'Finder',
    words: ['finder'],
    what: 'Reopens Finder. A copy under way stops',
    programs: ['Finder'],
    back: 'at-once',
  },
  {
    id: 'dock',
    title: 'Dock',
    named: 'the Dock',
    words: ['dock', 'launchpad', 'mission control', 'app switcher'],
    what: 'Also mends Mission Control and Launchpad',
    programs: ['Dock'],
    back: 'at-once',
  },
  {
    id: 'menu-bar',
    title: 'Menu Bar',
    named: 'the menu bar',
    words: ['menu bar', 'menubar', 'control centre', 'control center'],
    what: 'Redraws its icons and Control Centre',
    programs: ['SystemUIServer', 'ControlCenter'],
    back: 'at-once',
  },
  {
    id: 'clipboard',
    title: 'Copy and Paste',
    named: 'copy and paste',
    words: ['copy paste', 'copy and paste', 'clipboard', 'pasteboard'],
    what: 'For when copying stops working. Empties what is copied',
    programs: ['pboard'],
    back: 'when-used',
  },
  {
    id: 'airdrop',
    title: 'AirDrop',
    named: 'AirDrop',
    words: ['airdrop', 'air drop', 'handoff'],
    what: 'Also mends Handoff',
    programs: ['sharingd'],
    back: 'when-used',
  },
  {
    id: 'notifications',
    title: 'Notifications',
    named: 'notifications',
    words: ['notifications', 'notification centre', 'notification center'],
    what: 'For notifications that stick or don’t show',
    programs: ['NotificationCenter'],
    back: 'at-once',
  },
  {
    id: 'icloud',
    title: 'iCloud Drive',
    named: 'iCloud Drive',
    words: ['icloud', 'icloud drive', 'icloud sync'],
    what: 'For files that won’t sync',
    programs: ['bird'],
    back: 'when-used',
  },
  {
    id: 'previews',
    title: 'Previews',
    named: 'Quick Look’s previews',
    words: ['quick look', 'quicklook', 'previews', 'thumbnails'],
    what: 'Clears the previews of files, so they are made again',
    refresh: [
      { file: '/usr/bin/qlmanage', args: ['-r'] },
      { file: '/usr/bin/qlmanage', args: ['-r', 'cache'] },
    ],
    refreshed: 'Previews refreshed. Each is made again when it’s next shown',
    also: [
      'refresh previews',
      'refresh quick look',
      'reset quick look',
      'qlmanage -r',
      'qlmanage -r cache',
    ],
  },
  {
    id: 'fonts',
    title: 'Fonts',
    named: 'fonts',
    words: ['fonts', 'font cache', 'font caches'],
    what: 'Clears the fonts’ caches. Apps show it once opened again',
    refresh: [{ file: '/usr/bin/atsutil', args: ['databases', '-removeUser'] }],
    refreshed: 'Font caches cleared. Apps show it once they’re opened again',
    also: [
      'refresh fonts',
      'clear font cache',
      'clear font caches',
      'reset font cache',
      'atsutil databases -removeuser',
    ],
  },
  {
    id: 'sound',
    title: 'Sound',
    named: 'sound',
    words: ['sound', 'audio', 'speakers'],
    what: 'Needs an administrator to restart: opens Sound settings',
    setting: 'x-apple.systempreferences:com.apple.Sound-Settings.extension',
  },
  {
    id: 'bluetooth',
    title: 'Bluetooth',
    named: 'Bluetooth',
    words: ['bluetooth'],
    what: 'Needs an administrator to restart: opens Bluetooth settings',
    setting: 'x-apple.systempreferences:com.apple.BluetoothSettings',
  },
  {
    id: 'camera',
    title: 'Camera',
    named: 'the camera',
    words: ['camera', 'webcam'],
    what: 'Needs an administrator to restart: opens Camera settings',
    setting: CAMERA_SETTING,
  },
];

/** A part's words, put into the shapes a person asks with. */
const ASKED: readonly ((word: string) => string)[] = [
  (word) => `fix ${word}`,
  (word) => `fix the ${word}`,
  (word) => `restart ${word}`,
  (word) => `restart the ${word}`,
  (word) => `relaunch ${word}`,
  (word) => `${word} not working`,
  (word) => `${word} isn't working`,
  (word) => `${word} stuck`,
  (word) => `${word} is stuck`,
  (word) => `${word} frozen`,
  (word) => `${word} is frozen`,
  (word) => `${word} broken`,
  (word) => `${word} is broken`,
];

/** The phrases that open the whole list. */
export const FIX_ANY = [
  'fix',
  'fix something',
  'fix my mac',
  'something is stuck',
  'restart part of macos',
];

/** Each phrase that names a part, with the part. */
const NAMED: ReadonlyMap<string, FixPart> = new Map(
  FIX_PARTS.flatMap((part) => [
    ...part.words.flatMap((word) =>
      ASKED.map((ask): [string, FixPart] => [ask(word), part]),
    ),
    ...(part.also ?? []).map((phrase): [string, FixPart] => [phrase, part]),
  ]),
);

/** Every phrase Fix Something is found by: the whole list's, then each
 *  part's. */
export const fixPhrases = (): string[] => [...FIX_ANY, ...NAMED.keys()];

/** The part a phrase of the card names, or null for one that names none. */
export const fixPartOf = (phrase: string): FixPart | null =>
  NAMED.get(phrase) ?? null;

/** The terminal command a part's restart or refresh stands for. */
export function fixCommand(part: FixPart): string | undefined {
  if (part.refresh) {
    return part.refresh
      .map(({ file, args }) => [file.split('/').at(-1), ...args].join(' '))
      .join(' && ');
  }
  return part.programs ? `killall ${part.programs.join(' ')}` : undefined;
}

/** What is done to a part: "Refresh" or "Restart". */
export const fixVerb = (part: FixPart): string =>
  part.refresh ? 'Refresh' : 'Restart';

/** How a restart went: it came back under a new number; it is still the
 *  same process, so it wasn't ended; it was ended and hasn't come back;
 *  or it wasn't running to begin with. */
export type FixOutcome = 'restarted' | 'not-ended' | 'not-back' | 'not-running';

/**
 * How a restart went, from the numbers of the part's processes before it
 * and after. Any of them still there means it wasn't ended; a number not
 * there before means it came back.
 */
export function fixOutcome(
  before: readonly number[],
  after: readonly number[],
): FixOutcome {
  if (before.length === 0) return 'not-running';
  if (after.some((pid) => before.includes(pid))) return 'not-ended';
  return after.length > 0 ? 'restarted' : 'not-back';
}

/** Whether to stop waiting: it is back, or it can be seen it wasn't
 *  ended. */
export const fixSettled = (outcome: FixOutcome): boolean =>
  outcome === 'restarted' || outcome === 'not-ended';

/** A name at the start of a sentence: "the Dock" as "The Dock", but
 *  "iCloud Drive" as it is. */
const capital = (text: string) =>
  /^[a-z]+(?:\s|$)/.test(text)
    ? text.charAt(0).toUpperCase() + text.slice(1)
    : text;

/** What the person is told of a refresh: done, or that one of its
 *  programs failed. */
export const refreshText = (part: FixPart, ok: boolean): string =>
  ok
    ? (part.refreshed ?? `${capital(part.named)} refreshed`)
    : `${capital(part.named)} couldn’t be refreshed`;

/** What the person is told of how it went, plainly. */
export function fixText(part: FixPart, outcome: FixOutcome): string {
  const name = capital(part.named);
  switch (outcome) {
    case 'restarted':
      return `${name} restarted`;
    case 'not-ended':
      return `${name} couldn’t be restarted`;
    case 'not-running':
      return part.back === 'when-used'
        ? `${name} isn’t running now. macOS starts it when it’s needed`
        : `${name} isn’t running now`;
    case 'not-back':
      return part.back === 'when-used'
        ? `${name} has stopped, and starts again when it’s next needed`
        : `${name} didn’t come back. Restarting your Mac will bring it back`;
  }
}
