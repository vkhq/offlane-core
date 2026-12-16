// SPDX-License-Identifier: GPL-3.0-or-later
// What the Offlane folder's one-file parts hold of settings, aliases and
// ranking, decided without touching the disk:
//
// - `settings.json`: the settings that go everywhere, as one flat list of
//   named settings ("launcher.showOn", "app.maxConcurrent"), with the tools'
//   settings last used ("tools.<tool>") and which tweaks are on
//   ("tweaks.<tweak>"). Readable.
// - `shortcuts.json`: aliases and item hotkeys, pins and hidden items.
//   Readable.
// - `learnt.locked`: learnt ranking and calculator history. Locked.
// - `this-mac.json`: this Mac's own settings, for setting up another one
//   like it, named by this Mac's id. Readable, and the proxy is kept without
//   its password.
//
// Which setting goes where is read from the list of where everything
// belongs (./register.ts), so a new setting goes where that list says.
// Anything read back from the folder is untrusted: it can never turn the
// launcher on or off, choose the scripts or save folder, or turn on what
// would have macOS ask for a permission. No Electron, Node or React imports.
import type { Fields } from './envelope';
import { isFields } from './envelope';
import { APP_SETTINGS, type Belongs, LAUNCHER_SETTINGS } from './register';

/** The working copy's own files the parts are made from, each read on its
 *  own at start: the app's settings, launcher.json, the tools' settings and
 *  the tweaks. */
export const SOURCES = ['app', 'launcher', 'tools', 'tweaks'] as const;
export type Source = (typeof SOURCES)[number];

/** The parts this makes, by their name in the folder's list of one-file
 *  parts, each with the sources it is made from. */
export const PART_SOURCES = {
  settings: ['app', 'launcher', 'tools', 'tweaks'],
  shortcuts: ['launcher'],
  learnt: ['launcher'],
  thisMac: ['app', 'launcher'],
} as const satisfies Record<string, readonly Source[]>;
export type SettingsPart = keyof typeof PART_SOURCES;

/** How one source was found at start: read whole, not there, or left as it
 *  was because it couldn't be read or is a newer Offlane's. */
export type Found = 'read' | 'missing' | 'setAside' | 'held';

/**
 * Whether a part made from `source` waits to be taken back from the folder:
 * when that source was there but couldn't be used, so the working copy
 * runs on what it starts with. Its empty part must then never be written
 * over the folder's. One that simply isn't there yet is new, and has
 * nothing to lose.
 */
export const waitsForFolder = (found: Found): boolean =>
  found === 'setAside' || found === 'held';

/** One part made from one source that waits to be taken back, as it is
 *  noted on this Mac: "settings.launcher". */
export type Waiting = `${SettingsPart}.${Source}`;

export const waitingName = (part: SettingsPart, source: Source): Waiting =>
  `${part}.${source}`;

const WAITING = new Set<string>(
  Object.entries(PART_SOURCES).flatMap(([part, sources]) =>
    sources.map((source) => `${part}.${source}`),
  ),
);

export const isWaiting = (value: unknown): value is Waiting =>
  typeof value === 'string' && WAITING.has(value);

/** What changes with use alone, never by the person's hand: ranking and
 *  calculator history, and the settings each tool was last run with. A
 *  change of these never ends a wait, and what the folder holds of them is
 *  merged with what use added meanwhile as it is taken in. */
export const CHANGED_BY_USE: ReadonlySet<Waiting> = new Set<Waiting>([
  'learnt.launcher',
  'settings.tools',
]);

/** When a part last changed, by a fingerprint of what it held then: so a
 *  part read again with nothing changed says the same time, and its file
 *  is the same, byte for byte. */
export interface ChangedAt {
  /** A fingerprint of what it held (`fingerprint`). */
  fingerprint: string;
  /** When that changed (ms). */
  at: number;
}

const FINGERPRINT = /^[0-9a-f]{32}$/;

/** Each lane's start and multiplier: FNV-1a's 32-bit prime and offset, and
 *  three more of the same kind, so the four lanes differ. */
const LANES = [
  [0x811c9dc5, 0x01000193],
  [0x050c5d1f, 0x01000197],
  [0x9e3779b9, 0x0100019d],
  [0x2545f491, 0x010001a1],
] as const;

/**
 * A fingerprint of a part's text, to tell whether it changed since it was
 * last noted: four lanes of FNV-1a over its characters, 32 hex digits. It
 * is no protection of what it is made from, and needs none: it is only
 * ever compared, and what it is made from is never secret, as a proxy's
 * password is taken out before. One made the same for two different texts
 * would only leave a part's time of change as it was; its file is still
 * written as it is.
 */
export function fingerprint(text: string): string {
  const lanes: number[] = LANES.map(([start]) => start);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    for (let lane = 0; lane < lanes.length; lane++) {
      lanes[lane] = Math.imul(lanes[lane] ^ code, LANES[lane][1]);
    }
  }
  return lanes
    .map((lane) => (lane >>> 0).toString(16).padStart(8, '0'))
    .join('');
}

const isPartName = (value: string): value is SettingsPart =>
  Object.hasOwn(PART_SOURCES, value);

/** This Mac's note on the parts, as it is read: those waiting, and when
 *  each last changed. Only what this Offlane knows, each once. */
export function readPartsNote(raw: unknown): {
  waiting: Set<Waiting>;
  changed: Map<SettingsPart, ChangedAt>;
} {
  const waiting = new Set<Waiting>();
  const changed = new Map<SettingsPart, ChangedAt>();
  if (!isFields(raw) || raw.v !== 1) return { waiting, changed };
  if (Array.isArray(raw.waiting)) {
    for (const each of raw.waiting.slice(0, WAITING.size)) {
      if (isWaiting(each)) waiting.add(each);
    }
  }
  if (isFields(raw.changed)) {
    for (const [part, entry] of Object.entries(raw.changed)) {
      if (!isPartName(part) || !isFields(entry)) continue;
      const { fingerprint: print, at } = entry;
      if (typeof print !== 'string' || !FINGERPRINT.test(print)) continue;
      if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
        continue;
      }
      changed.set(part, { fingerprint: print, at });
    }
  }
  return { waiting, changed };
}

/** The note as it is written. */
export const partsNoteFile = (
  waiting: ReadonlySet<Waiting>,
  changed: ReadonlyMap<SettingsPart, ChangedAt>,
) => ({
  v: 1,
  waiting: [...waiting].sort(),
  changed: Object.fromEntries(changed),
});

// ---- Names

/** The settings of the app and of the launcher that belong as `belongs`
 *  says, in the order the list has them. */
export const appNames = (belongs: Belongs): string[] =>
  Object.entries(APP_SETTINGS)
    .filter(([, place]) => place.belongs === belongs)
    .map(([name]) => name);

export const launcherNames = (belongs: Belongs): string[] =>
  Object.entries(LAUNCHER_SETTINGS)
    .filter(([, place]) => place.belongs === belongs)
    .map(([name]) => name);

/** The sections of `settings.json` and `this-mac.json`, each a prefix of
 *  the names in it. */
export const SECTIONS = ['app', 'launcher', 'tools', 'tweaks'] as const;
export type Section = (typeof SECTIONS)[number];

/** The longest name of a setting kept, after its section. */
const MAX_NAME = 64;
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** A flat list of named settings, split into its sections: each name in
 *  the section it starts with. A name without a known section, or not one
 *  that could be a setting's, is left out: a later Offlane's, kept in the
 *  file as it was. */
export function splitSettings(
  value: Readonly<Fields>,
): Record<Section, Record<string, unknown>> {
  const split: Record<Section, Record<string, unknown>> = {
    app: {},
    launcher: {},
    tools: {},
    tweaks: {},
  };
  for (const [key, each] of Object.entries(value)) {
    const dot = key.indexOf('.');
    if (dot < 0) continue;
    const section = key.slice(0, dot);
    const name = key.slice(dot + 1);
    if (!(SECTIONS as readonly string[]).includes(section)) continue;
    if (name.length > MAX_NAME || !NAME.test(name)) continue;
    // Made as pairs, so a name such as `__proto__` is refused above and
    // never becomes the object's prototype.
    split[section as Section][name] = each;
  }
  return split;
}

/** Sections made into one flat list of named settings. */
export function joinSettings(
  sections: Partial<Record<Section, Readonly<Record<string, unknown>>>>,
): Fields {
  const pairs: [string, unknown][] = [];
  for (const section of SECTIONS) {
    for (const [name, each] of Object.entries(sections[section] ?? {})) {
      if (each !== undefined) pairs.push([`${section}.${name}`, each]);
    }
  }
  return Object.fromEntries(pairs);
}

// ---- What is never taken in

/** The launcher's settings a folder never changes: it can't turn the
 *  launcher on or off, or choose the folder scripts are run from. */
export const NEVER_LAUNCHER: readonly string[] = ['enabled', 'scriptsFolder'];

/** The launcher's settings that have macOS ask for a permission as they are
 *  turned on, or could: file search and the screenshots list look in
 *  folders macOS asks about. A folder can turn them off, never on: one that
 *  is on in the folder waits until the person turns it on here. */
export const ASKS_WHEN_ON: readonly string[] = [
  'useFinderSelection',
  'speakToType',
  'closeLastWindowQuits',
  'dismissNotifications',
  'bluetoothOffAsleep',
  'externalBrightness',
  'fileIndex',
  'screenshotFinder',
];

/** The app's settings a folder never changes: the save folder, the browser
 *  sign-ins are taken from, and the proxy, which is shown and asked about
 *  first. */
export const NEVER_APP: readonly string[] = [
  'downloadDir',
  'cookiesBrowser',
  'proxy',
];

/** Of the launcher's settings read from a folder, those that may be taken
 *  in here. */
export function launcherToTakeIn(
  read: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(read).filter(
      ([name, value]) =>
        !NEVER_LAUNCHER.includes(name) &&
        !(ASKS_WHEN_ON.includes(name) && value === true),
    ),
  );
}

/** Of the app's settings read from a folder, those that may be taken in
 *  here. */
export function appToTakeIn(
  read: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(read).filter(([name]) => !NEVER_APP.includes(name)),
  );
}

/**
 * A proxy as it is kept in the folder: without its password, which stays
 * in this Mac's settings only. The user name stays, so the person knows
 * which one to type. Anything that isn't a proxy's address is kept as
 * nothing.
 */
export function proxyWithoutPassword(proxy: unknown): string {
  if (typeof proxy !== 'string' || proxy === '') return '';
  let url: URL;
  try {
    url = new URL(proxy);
  } catch {
    return '';
  }
  // One written without `//`, as `socks5:me:secret@host` can be, has no
  // host the URL can see, so its password can't be taken out: it is kept
  // as nothing.
  if (url.host === '') return '';
  url.password = '';
  return url.href.replace(/\/$/, proxy.endsWith('/') ? '/' : '');
}

// ---- This Mac's own

/** The keys of `this-mac.json` beside its settings. */
export const THIS_MAC_KEYS = [
  'mac',
  'displays',
  'idleCloser',
  'sound',
  'home',
] as const;
