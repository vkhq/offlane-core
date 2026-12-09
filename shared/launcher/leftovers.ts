// SPDX-License-Identifier: GPL-3.0-or-later
// App Remover's rules: which apps may be removed, and which of what is in
// ~/Library an app left behind. Only the rules are here, on names; the
// feature reads the disk and moves things to the Trash. No Electron, Node or
// React imports, so every face and the unit tests load it.
import { sizeText } from './held';

/** The folders in ~/Library an app leaves things in, in the order they are
 *  listed. `Preferences/ByHost` holds the preferences kept for this Mac
 *  only. */
export const LIBRARY_PLACES = [
  'Application Support',
  'Caches',
  'Preferences',
  'Preferences/ByHost',
  'Containers',
  'Group Containers',
  'Logs',
  'Saved Application State',
  'HTTPStorages',
  'LaunchAgents',
] as const;

export type LibraryPlace = (typeof LIBRARY_PLACES)[number];

/** Where a folder named as the app is its own: elsewhere only its bundle
 *  id says so, as names there are too often shared. */
const BY_NAME: ReadonlySet<LibraryPlace> = new Set([
  'Application Support',
  'Caches',
  'Logs',
]);

/** What an entry's name ends with after the bundle id it is named by. */
const SUFFIXES = ['.plist', '.savedstate', '.binarycookies'];

/** A name shorter than this is never matched by name alone: it is too
 *  likely to be another's. */
const SHORTEST_NAME = 3;

/** An app to be removed, as the app list has it. */
export interface RemovableApp {
  /** Its bundle id; the path for one with none, as the app list has it. */
  bundleId: string;
  /** The .app bundle. */
  path: string;
  name: string;
  /** Its other names ("Code" for Visual Studio Code). */
  altNames?: readonly string[];
}

/** The other apps installed, so that nothing of theirs is taken. */
export interface OtherApps {
  bundleIds: readonly string[];
  names: readonly string[];
}

/** One thing in ~/Library an app left. */
export interface Leftover {
  place: LibraryPlace;
  /** Its name in that folder. */
  name: string;
  /** How it was known as the app's: by its bundle id, by the app's name,
   *  or, for a group container, by the maker's part of its bundle id. */
  by: 'bundle-id' | 'name' | 'maker';
  /** Another app installed may use it too, so it isn't ticked. */
  shared: boolean;
}

const lower = (text: string) => text.toLowerCase();

/** Whether a name is a bundle id or one under it ("com.maker.app" and
 *  "com.maker.app.helper" for "com.maker.app"). */
export function under(name: string, id: string): boolean {
  const a = lower(name);
  const b = lower(id);
  return b !== '' && (a === b || a.startsWith(`${b}.`));
}

/** A name without what it ends with after a bundle id. */
export function stem(name: string): string {
  const named = lower(name);
  const suffix = SUFFIXES.find((one) => named.endsWith(one));
  return suffix ? name.slice(0, -suffix.length) : name;
}

/** A group container's name without its team or `group.` prefix: what is
 *  left is usually a bundle id, or the maker's part of one. */
export function groupStem(name: string): string {
  if (/^group\./i.test(name)) return name.slice('group.'.length);
  const team = /^[A-Z0-9]{10}\./.exec(name);
  return team ? name.slice(team[0].length) : name;
}

/** The maker's part of a bundle id ("com.maker" of "com.maker.app"), or
 *  null for one too short to have one apart from the app's own. */
export function makerOf(bundleId: string): string | null {
  const parts = bundleId.split('.');
  return parts.length >= 3 && parts.every(Boolean)
    ? lower(parts.slice(0, 2).join('.'))
    : null;
}

/** The longest of these ids that a name is, or is under; null if none. */
function ownerOf(name: string, ids: readonly string[]): string | null {
  let owner: string | null = null;
  for (const id of ids) {
    if (under(name, id) && (owner === null || id.length > owner.length)) {
      owner = id;
    }
  }
  return owner;
}

/** Whether the app has a bundle id of its own: the app list gives one
 *  with none its path instead. */
const hasBundleId = (app: RemovableApp) =>
  app.bundleId !== '' &&
  app.bundleId !== app.path &&
  !app.bundleId.includes('/');

/**
 * Whether one entry of a ~/Library folder is the app's, and how. It is the
 * app's if it is named by the app's bundle id, or by one under it, unless a
 * longer bundle id of another installed app names it. In Application
 * Support, Caches and Logs a folder named exactly as the app is its own too,
 * unless another installed app has that name. A group container is the
 * app's if its name, without its team, is the app's bundle id or the
 * maker's part of it; it is shared if another installed app has the same
 * maker. Nothing named by Offlane's own bundle id or name is ever the
 * app's: those are passed in `others`.
 */
export function leftoverOf(
  place: LibraryPlace,
  name: string,
  app: RemovableApp,
  others: OtherApps,
): Leftover | null {
  if (!hasBundleId(app) || name === '' || name.startsWith('.')) return null;
  const theirs = others.bundleIds.filter(
    (id) => lower(id) !== lower(app.bundleId),
  );
  const ids = [app.bundleId, ...theirs];
  const maker = makerOf(app.bundleId);
  const sharesMaker =
    maker !== null && theirs.some((id) => makerOf(id) === maker);

  if (place === 'Group Containers') {
    const rest = groupStem(name);
    const owner = ownerOf(rest, ids);
    if (owner !== null) {
      return owner === app.bundleId
        ? { place, name, by: 'bundle-id', shared: sharesMaker }
        : null;
    }
    return maker !== null && under(rest, maker)
      ? { place, name, by: 'maker', shared: sharesMaker }
      : null;
  }

  const owner = ownerOf(stem(name), ids);
  if (owner !== null) {
    return owner === app.bundleId
      ? { place, name, by: 'bundle-id', shared: false }
      : null;
  }
  if (!BY_NAME.has(place)) return null;
  const named = lower(name);
  const mine = namesOf(app).some((one) => lower(one) === named);
  const another = others.names.some((one) => lower(one) === named);
  return mine && !another ? { place, name, by: 'name', shared: false } : null;
}

/** The names an app goes by, long enough to be matched alone: its name,
 *  its other names and its bundle's file name. */
function namesOf(app: RemovableApp): string[] {
  const file = /([^/]+)\.app\/?$/i.exec(app.path)?.[1] ?? '';
  return [app.name, ...(app.altNames ?? []), file]
    .map((one) => one.trim())
    .filter((one) => one.length >= SHORTEST_NAME && !one.includes('/'));
}

/**
 * Everything the app left, of what each place holds, in the order of the
 * places and then by name.
 */
export function leftoversOf(
  listing: ReadonlyMap<LibraryPlace, readonly string[]>,
  app: RemovableApp,
  others: OtherApps,
): Leftover[] {
  return LIBRARY_PLACES.flatMap((place) =>
    [...(listing.get(place) ?? [])]
      .sort((a, b) => a.localeCompare(b, 'en'))
      .flatMap((name) => leftoverOf(place, name, app, others) ?? []),
  );
}

/** Whether a leftover is ticked to go as the list shows: all but those
 *  another app may use. */
export const tickedAtFirst = (leftover: Leftover) => !leftover.shared;

/** Where a leftover is, as the list shows it. */
export const leftoverLabel = ({
  place,
  name,
}: Pick<Leftover, 'place' | 'name'>) => `~/Library/${place}/${name}`;

/** Apple's bundle ids. */
const APPLE = 'com.apple.';

/** Whether an app came with macOS or is one of Apple's: never removed. */
export const cameWithMac = (app: Pick<RemovableApp, 'bundleId' | 'path'>) =>
  app.path.startsWith('/System/') || lower(app.bundleId).startsWith(APPLE);

/**
 * Why an app can't be removed, as a sentence; null if it can. Only an app
 * in /Applications or ~/Applications can be: never one that came with
 * macOS, one of Apple's, Offlane itself, or one inside another app. One
 * without a bundle id can't be either, as what it left can't be told
 * apart.
 */
export function removeRefusal(
  app: RemovableApp,
  home: string,
  own: { bundleId: string; name: string },
): string | null {
  const where = app.path.replace(/\/+$/, '');
  if (cameWithMac(app)) {
    return `${app.name} came with macOS, so it can’t be removed`;
  }
  if (lower(app.bundleId) === lower(own.bundleId)) {
    return `${own.name} can’t remove itself`;
  }
  const roots = ['/Applications/', `${home.replace(/\/+$/, '')}/Applications/`];
  const inside = roots.find((root) => where.startsWith(root));
  if (
    !inside ||
    !/\.app$/i.test(where) ||
    where.split('/').some((part) => part === '..' || part === '.') ||
    // An app inside another: a part of that one.
    /\.app\//i.test(where.slice(inside.length))
  ) {
    return `${app.name} isn’t in Applications, so it can’t be removed here`;
  }
  if (!hasBundleId(app)) {
    return `${app.name} has no bundle ID, so what it left can’t be found`;
  }
  return null;
}

/** A size as the list says it: "248 MB"; "At least 1.2 GB" where not all
 *  of it could be counted. */
export const leftoverSize = (bytes: number, whole: boolean) =>
  whole ? sizeText(bytes) : `At least ${sizeText(bytes)}`;

/** What ↵ is asked again for: the app, and how many of what it left go,
 *  with their size. */
export function removeQuestion(
  name: string,
  count: number,
  bytes: number,
): string {
  if (count === 0) return `Move ${name} to the Trash? ↵ again`;
  const items =
    count === 1 ? '1 item' : `${count.toLocaleString('en-GB')} items`;
  return `Move ${name} and ${items} it left (${leftoverSize(bytes, true)}) to the Trash? ↵ again`;
}

/** What is said once it is done: the app went, and how many of what it
 *  left went, or couldn't. */
export function removedText(name: string, moved: number, left: number): string {
  const said = `${name} was moved to the Trash.`;
  if (moved === 0 && left === 0) return said;
  const went =
    moved === 0
      ? ''
      : moved === 1
        ? ' 1 item it left went with it.'
        : ` ${moved.toLocaleString('en-GB')} items it left went with it.`;
  const stayed =
    left === 0
      ? ''
      : left === 1
        ? ' 1 couldn’t be moved.'
        : ` ${left.toLocaleString('en-GB')} couldn’t be moved.`;
  return `${said}${went}${stayed}`;
}
