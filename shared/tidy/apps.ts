// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy's rules for apps: which apps haven't been opened for a while,
// what apps that are gone left in ~/Library, and what starts when the
// person logs in. Which entries are an app's is decided by App Remover's
// rules, in shared/launcher/leftovers.ts, run here on the bundle ids of
// apps that are no longer installed. The rules are pure functions on
// names, dates and plists; the scanner reads the disk and moves things to
// the Trash. No Electron, Node or React imports, so every face and the
// unit tests load it.
import { sizeText } from '../launcher/held';
import {
  cameWithMac,
  groupStem,
  LIBRARY_PLACES,
  type LibraryPlace,
  leftoversOf,
  makerOf,
  type RemovableApp,
  removeRefusal,
  stem,
  under,
} from '../launcher/leftovers';
import type { PlistValue } from '../launcher/plist';
import type { KeptReason, TidyGroupState, TidySure } from './rules';

/** Each section's id, in the order the view lists them. */
export const APP_TIDY_SECTIONS = [
  'unused-apps',
  'leftovers',
  'login-items',
] as const;

export type AppTidySection = (typeof APP_TIDY_SECTIONS)[number];

export const isAppTidySection = (value: unknown): value is AppTidySection =>
  APP_TIDY_SECTIONS.includes(value as AppTidySection);

/** What each section is, as its heading says it. */
export interface AppTidySectionSpec {
  id: AppTidySection;
  /** Title Case, as the section's heading. */
  title: string;
  /** What it is and why it may go, as one plain sentence. */
  why: string;
  sure: TidySure;
}

export const APP_TIDY_SPECS: readonly AppTidySectionSpec[] = [
  {
    id: 'unused-apps',
    title: 'Unused Apps',
    why: 'Apps you haven’t opened for a while. They may still be yours to keep, so look first.',
    sure: 'check',
  },
  {
    id: 'leftovers',
    title: 'Left by Removed Apps',
    why: 'Settings, caches and data in your Library named for apps that are no longer on this Mac.',
    sure: 'likely',
  },
  {
    id: 'login-items',
    title: 'Login Items',
    why: 'What starts when you log in. One whose app is gone does nothing but slow the start down.',
    sure: 'check',
  },
];

/** The section with this id. */
export function appTidySpec(id: AppTidySection): AppTidySectionSpec {
  const spec = APP_TIDY_SPECS.find((one) => one.id === id);
  if (!spec) throw new Error('There’s no such section');
  return spec;
}

// Unused apps.

/** The ages, in months, an app may be chosen unused for, and the one
 *  chosen until the person picks another. */
export const UNUSED_MONTHS = [3, 6, 12, 24] as const;
export const DEFAULT_UNUSED_MONTHS = 6;

/** A chosen age as it is, when it is one of those offered; else the
 *  default. Every argument is untrusted. */
export function unusedMonths(value: unknown): number {
  return UNUSED_MONTHS.find((one) => one === value) ?? DEFAULT_UNUSED_MONTHS;
}

/** The time `months` calendar months before `now`, in ms. A day past the
 *  end of a shorter month is that month's last: 31 May less three months
 *  is 28 or 29 February. */
export function monthsBefore(now: number, months: number): number {
  const date = new Date(now);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - months);
  const last = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
  ).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.getTime();
}

/** What is known of when an app was used: when macOS last saw it opened
 *  (null if never), and when it came onto this Mac (null if that can't be
 *  told). */
export interface AppUseFacts {
  lastUsed: number | null;
  addedAt: number | null;
}

/**
 * Whether an app hasn't been opened for the chosen number of months. Its
 * age runs from the later of when it was last opened and when it came onto
 * this Mac: an app installed last week and not opened yet isn't unused.
 * Where neither is known, it can't be called unused. A time in the future
 * counts as now.
 */
export function unusedFor(
  facts: AppUseFacts,
  now: number,
  months: number,
): boolean {
  const times = [facts.lastUsed, facts.addedAt].filter(
    (one): one is number => one !== null && Number.isFinite(one) && one > 0,
  );
  if (times.length === 0) return false;
  return Math.max(...times) < monthsBefore(now, months);
}

/** Whole months from `then` to `now`, counted as a calendar counts them:
 *  never less than zero. */
export function monthsSince(then: number, now: number): number {
  if (!(then < now)) return 0;
  let months = 0;
  while (months < 1200 && monthsBefore(now, months + 1) >= then) months += 1;
  return months;
}

/** When an app was last opened, as its row says it. */
export function lastOpenedText(lastUsed: number | null, now: number): string {
  if (lastUsed === null) return 'No record of it being opened';
  const months = monthsSince(lastUsed, now);
  if (months < 1) return 'Opened this month';
  if (months < 24) {
    return months === 1
      ? 'Last opened a month ago'
      : `Last opened ${months} months ago`;
  }
  return `Last opened ${Math.floor(months / 12)} years ago`;
}

/** The app Offlane is, as the rules need it. */
export interface OwnApp {
  bundleId: string;
  name: string;
}

/**
 * Whether an installed app is ever listed as unused: only one App Remover
 * may remove (in Applications, with a bundle id of its own, not one that
 * came with macOS, not Offlane itself).
 */
export function unusedListable(
  app: RemovableApp,
  home: string,
  own: OwnApp,
): boolean {
  return removeRefusal(app, home, own) === null;
}

// What removed apps left.

/** A bundle id: three parts or more, of letters, digits and hyphens. */
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9_-]+){2,}$/;

/** What `Preferences/ByHost` adds to a bundle id: this Mac's own id. */
const HOST_ID =
  /\.[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$|\.[0-9a-f]{12}$/i;

/**
 * The bundle id a ~/Library entry is named by, or null if its name isn't
 * one. A group container's team or `group.` comes off first, and so do the
 * endings App Remover knows and the Mac's own id in ByHost.
 */
export function bundleIdOfEntry(
  place: LibraryPlace,
  name: string,
): string | null {
  if (name === '' || name.startsWith('.') || name.includes('/')) return null;
  let id = place === 'Group Containers' ? groupStem(name) : stem(name);
  if (place === 'Preferences/ByHost') id = id.replace(HOST_ID, '');
  return BUNDLE_ID.test(id) ? id : null;
}

/**
 * Whether a bundle id may still be in use by something on this Mac: one of
 * Apple's; an app known, or one under it; one under it (an app's part may
 * use its maker's folders); or one from a maker that still has an app
 * here, as makers share updaters and helpers across their apps. Anything
 * like that is never offered as left by a removed app.
 */
export function stillInUse(id: string, known: readonly string[]): boolean {
  if (cameWithMac({ bundleId: id, path: '' })) return true;
  const maker = makerOf(id);
  return known.some(
    (one) =>
      under(id, one) ||
      under(one, id) ||
      (maker !== null && makerOf(one) === maker),
  );
}

/**
 * The bundle ids ~/Library holds things for, of apps no longer here: one
 * for each removed app, the shortest of those that are one under another
 * ("com.maker.app" for "com.maker.app.helper"), sorted.
 */
export function removedAppIds(
  listing: ReadonlyMap<LibraryPlace, readonly string[]>,
  known: readonly string[],
): string[] {
  const ids = new Map<string, string>();
  for (const place of LIBRARY_PLACES) {
    for (const name of listing.get(place) ?? []) {
      const id = bundleIdOfEntry(place, name);
      if (id === null || stillInUse(id, known)) continue;
      const key = id.toLowerCase();
      if (!ids.has(key)) ids.set(key, id);
    }
  }
  const all = [...ids.values()];
  return all
    .filter((id) => !all.some((other) => other !== id && under(id, other)))
    .sort((a, b) => a.localeCompare(b, 'en'));
}

/** One thing in ~/Library a removed app left. */
export interface RemovedLeftover {
  place: LibraryPlace;
  name: string;
  /** The bundle id of the app that left it. */
  appId: string;
}

/**
 * What removed apps left, found by App Remover's rules as if each were
 * being removed, with every app still here as the others. Only what is
 * named by the bundle id is taken: a removed app's name can't be known,
 * and a group container another app may share is never offered.
 */
export function removedLeftovers(
  listing: ReadonlyMap<LibraryPlace, readonly string[]>,
  known: readonly string[],
): RemovedLeftover[] {
  const ids = removedAppIds(listing, known);
  const seen = new Set<string>();
  const found: RemovedLeftover[] = [];
  for (const appId of ids) {
    const gone: RemovableApp = { bundleId: appId, path: '', name: '' };
    const others = {
      bundleIds: [...known, ...ids.filter((id) => id !== appId)],
      names: [],
    };
    for (const one of leftoversOf(listing, gone, others)) {
      if (one.by !== 'bundle-id' || one.shared) continue;
      // Still checked one by one: a name the rules took through a maker or
      // a longer id must not be any app's that is here.
      const id = bundleIdOfEntry(one.place, one.name);
      if (id === null || stillInUse(id, known)) continue;
      const key = `${one.place}/${one.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ place: one.place, name: one.name, appId });
    }
  }
  return found;
}

// Login items.

/** What a user LaunchAgent's plist says: its label, the program it starts
 *  (null where it names none), and when. */
export interface LaunchAgentFacts {
  label: string | null;
  program: string | null;
  runAtLoad: boolean;
  keepAlive: boolean;
  disabled: boolean;
}

const isDict = (value: unknown): value is Record<string, PlistValue> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What a LaunchAgent's plist says, or null if it isn't one launchd would
 *  read. Every value in it is untrusted. */
export function launchAgentFacts(
  plist: PlistValue | null,
): LaunchAgentFacts | null {
  if (!isDict(plist)) return null;
  const label = typeof plist.Label === 'string' ? plist.Label : null;
  const args = plist.ProgramArguments;
  const program =
    typeof plist.Program === 'string'
      ? plist.Program
      : Array.isArray(args) && typeof args[0] === 'string'
        ? args[0]
        : null;
  return {
    label,
    program: program === '' ? null : program,
    runAtLoad: plist.RunAtLoad === true,
    keepAlive: plist.KeepAlive === true || isDict(plist.KeepAlive),
    disabled: plist.Disabled === true,
  };
}

/** Whether a LaunchAgent is ever listed: never Apple's, nor Offlane's own,
 *  by its label or its file's name. */
export function agentListable(
  fileName: string,
  facts: Pick<LaunchAgentFacts, 'label'> | null,
  own: OwnApp,
): boolean {
  const names = [fileName.replace(/\.plist$/i, ''), facts?.label ?? ''];
  return !names.some(
    (name) =>
      name.toLowerCase().startsWith('com.apple.') ||
      (name !== '' && under(name, own.bundleId)),
  );
}

/** Whether a program's path can be checked: an absolute one. A bare name
 *  is found on PATH by launchd, which isn't looked at. */
export const checkable = (program: string | null): program is string =>
  program !== null && program.startsWith('/') && !program.includes('\0');

/** The app a program is inside, by its bundle's name ("Maker Notes" for
 *  "/Applications/Maker Notes.app/Contents/MacOS/notes"), else the
 *  program's own file name. */
export function programName(program: string): string {
  const bundle = /\/([^/]+)\.app\//i.exec(program)?.[1];
  if (bundle) return bundle;
  return program.split('/').filter(Boolean).at(-1) ?? program;
}

/** What a LaunchAgent does, as its row says it. `missing` is whether its
 *  program is gone, or null where that can't be told. */
export function agentText(
  facts: LaunchAgentFacts | null,
  missing: boolean | null,
): string {
  if (facts === null) return 'It can’t be read, so what it starts isn’t known.';
  const when = facts.disabled
    ? 'Turned off.'
    : facts.keepAlive
      ? 'Kept running.'
      : facts.runAtLoad
        ? 'Starts at login.'
        : 'Starts when asked.';
  if (facts.program === null) return when;
  if (missing === true) return `${when} What it starts is gone.`;
  return `${when} It starts ${programName(facts.program)}.`;
}

/** Whether a LaunchAgent is ticked to go as the list first shows it: only
 *  one whose program is known to be gone. */
export const agentTickedAtFirst = (missing: boolean | null) => missing === true;

/** A login item macOS keeps in System Settings, as System Events lists it:
 *  its name and the path it opens. */
export interface LoginItem {
  name: string;
  path: string;
}

/** The most login items read: more than any Mac has. */
const MOST_LOGIN_ITEMS = 500;

/**
 * The login items in System Events' answer: a line for each, its name and
 * path apart by a tab. Lines without both are skipped.
 */
export function parseLoginItems(text: string): LoginItem[] {
  const items: LoginItem[] = [];
  for (const line of text.split('\n')) {
    const [name = '', where = '', ...rest] = line
      .replace(/\r$/, '')
      .split('\t');
    if (rest.length > 0 || name.trim() === '' || where.trim() === '') continue;
    items.push({ name: name.trim(), path: where.trim() });
    if (items.length >= MOST_LOGIN_ITEMS) break;
  }
  return items;
}

/** What a login item does, as its row says it. */
export function loginItemText(missing: boolean | null): string {
  return missing === true
    ? 'Opens at login, but what it opens is gone. Remove it in System Settings › General › Login Items.'
    : 'Opens at login. Remove it in System Settings › General › Login Items.';
}

/** Said where System Events wouldn't list the login items. `app` is the
 *  app macOS holds responsible. */
export function loginItemsRefusedText(app: string): string {
  return `To list the apps that open at login, allow ${app} to control System Events in System Settings › Privacy & Security › Automation.`;
}

/** Said where macOS hasn't kept count of which apps are opened. */
export const UNUSED_UNKNOWN_TEXT =
  'macOS hasn’t kept a record of which apps are opened, so unused ones can’t be told. Spotlight may be turned off.';

// The view.

/** Why something found is kept as it is, or null if it may go. `listed`:
 *  it is only listed, as macOS keeps it. */
export type AppKeptReason = KeptReason | 'listed';

/** One thing a scan found, as the view lists it. Where it is stays in the
 *  core: it is named only by its id. */
export interface AppTidyItem {
  /** Names it in this scan only. */
  id: string;
  section: AppTidySection;
  /** An app's name; else where it is, from the home folder:
   *  "~/Library/Caches/com.maker.notes". */
  label: string;
  /** A plain sentence under it: when it was opened, which app left it, or
   *  what it starts. */
  detail: string;
  bytes: number;
  /** False where not all of it could be counted. */
  whole: boolean;
  kept: AppKeptReason;
  /** Ticked to go as the list first shows it. */
  ticked: boolean;
}

/** Whether a thing found may be ticked to go. */
export const appMovable = (item: Pick<AppTidyItem, 'kept'>) =>
  item.kept === null;

/** Why a thing found can't go, as a sentence; null if it can. */
export function appMoveRefusal(item: Pick<AppTidyItem, 'kept'>): string | null {
  switch (item.kept) {
    case 'running':
      return 'It’s open, so it can’t be moved now';
    case 'apps-unknown':
      return 'Which apps are open can’t be told on this Mac';
    case 'listed':
      return 'Remove it in System Settings › General › Login Items';
    case null:
      return null;
  }
}

/** Why a kept thing stays, as its row says it. */
export function appKeptText(kept: AppKeptReason): string | null {
  switch (kept) {
    case 'running':
      return 'Kept: it’s open.';
    case 'apps-unknown':
      return 'Kept: which apps are open can’t be told.';
    case 'listed':
    case null:
      return null;
  }
}

/** Which app left a thing, as its row says it. */
export const leftByText = (appId: string) =>
  `Left by ${appId}, which is no longer on this Mac.`;

/** One section of a scan, as the view heads it. */
export interface AppTidyGroup {
  section: AppTidySection;
  title: string;
  why: string;
  sure: TidySure;
  state: TidyGroupState;
  /** Said where the section couldn't be read; null otherwise. */
  note: string | null;
  count: number;
  bytes: number;
  whole: boolean;
  /** Of those, what may go now. */
  movableBytes: number;
}

/** A section's total size as the view says it. */
export const appTidySize = (bytes: number, whole: boolean) =>
  whole ? sizeText(bytes) : `At least ${sizeText(bytes)}`;

/** A scan's answer: one group for each section, and what they add up to.
 *  The things found are read a page at a time with `items`. */
export interface AppTidyReport {
  scannedAt: number;
  /** The months apps were found unused for. */
  months: number;
  groups: AppTidyGroup[];
  count: number;
  bytes: number;
  movableBytes: number;
}

/** A page of what a scan found, biggest first within each section. */
export interface AppTidyPage {
  items: AppTidyItem[];
  total: number;
  next: number | null;
}

/** What moving to the Trash did. */
export interface AppTidyMoved {
  moved: number;
  left: number;
  bytes: number;
  text: string;
}
