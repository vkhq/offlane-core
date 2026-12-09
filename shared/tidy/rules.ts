// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy's rules: where in the home folder space can be won back, what
// each thing found there is, why it is safe to remove and how sure that is.
// The rules are data, and the decisions on them are pure functions: the
// scanner reads the disk and moves things to the Trash. Nothing is ever
// deleted directly. No Electron, Node or React imports, so every face and
// the unit tests load it.
import type { RunningApp } from '../launcher/appActions';
import { sizeText } from '../launcher/held';

/** Each rule's id, in the order the scan lists them. */
export const TIDY_RULE_IDS = [
  'user-caches',
  'logs',
  'xcode-derived-data',
  'xcode-device-support',
  'simulator-caches',
  'xcode-archives',
  'package-caches',
  'ios-backups',
  'old-downloads',
  'trash',
] as const;

export type TidyRuleId = (typeof TIDY_RULE_IDS)[number];

/** How sure we are that removing something is safe. `sure`: it is made
 *  again when needed. `likely`: it is made again, but slowly, or only when
 *  something is plugged in. `check`: it may be the person's own, so they
 *  look first. */
export type TidySure = 'sure' | 'likely' | 'check';

/** What can be done with what a rule finds. `trash`: each thing may be
 *  moved to the Trash. `list`: it is only listed, for the person to deal
 *  with in the app that made it. `empty`: it is the Trash itself, which is
 *  only ever emptied. */
export type TidyAction = 'trash' | 'list' | 'empty';

export interface TidyRule {
  id: TidyRuleId;
  /** Title Case, as the section's heading. */
  title: string;
  /** What it is and why it is safe to remove, as one plain sentence. */
  why: string;
  sure: TidySure;
  action: TidyAction;
  /** Where, from the home folder: each entry in these folders is one thing
   *  found, unless `whole` says each folder is. */
  places: readonly string[];
  /** Each folder is one thing, not each entry in it: its parts mean
   *  nothing apart. */
  whole?: boolean;
  /** Entries named for an app (by its bundle id, or by its name) are kept
   *  while that app runs: it may be using them. */
  keptForRunningApps?: boolean;
  /** Bundle ids of apps that use the whole place: while one runs, nothing
   *  the rule finds is moved. */
  usedBy?: readonly string[];
  /** Only what was last changed longer ago than the chosen age is found. */
  aged?: boolean;
  /** macOS keeps the place private unless Full Disk Access is on, so a
   *  refusal to read it is said as that. */
  private?: boolean;
}

/** The rules, in the order they are listed. Paths are from the home folder,
 *  never above it. */
export const TIDY_RULES: readonly TidyRule[] = [
  {
    id: 'user-caches',
    title: 'App Caches',
    why: 'Apps keep copies here to be quicker, and make them again when they’re needed.',
    sure: 'sure',
    action: 'trash',
    places: ['Library/Caches'],
    keptForRunningApps: true,
  },
  {
    id: 'logs',
    title: 'Logs',
    why: 'Records apps keep of what they did, needed only to look into a problem.',
    sure: 'sure',
    action: 'trash',
    places: ['Library/Logs'],
    keptForRunningApps: true,
  },
  {
    id: 'xcode-derived-data',
    title: 'Xcode Build Output',
    why: 'What Xcode built from your projects, built again the next time you build.',
    sure: 'sure',
    action: 'trash',
    places: ['Library/Developer/Xcode/DerivedData'],
    usedBy: ['com.apple.dt.Xcode'],
  },
  {
    id: 'xcode-device-support',
    title: 'Device Support Files',
    why: 'Files Xcode copied from devices you once connected, copied again when one is connected.',
    sure: 'likely',
    action: 'trash',
    places: [
      'Library/Developer/Xcode/iOS DeviceSupport',
      'Library/Developer/Xcode/watchOS DeviceSupport',
      'Library/Developer/Xcode/tvOS DeviceSupport',
      'Library/Developer/Xcode/visionOS DeviceSupport',
    ],
    usedBy: ['com.apple.dt.Xcode'],
  },
  {
    id: 'simulator-caches',
    title: 'Simulator Caches',
    why: 'Copies the Simulator keeps to start quicker, made again when it next starts.',
    sure: 'sure',
    action: 'trash',
    places: ['Library/Developer/CoreSimulator/Caches'],
    usedBy: ['com.apple.dt.Xcode', 'com.apple.iphonesimulator'],
  },
  {
    id: 'xcode-archives',
    title: 'Xcode Archives',
    why: 'Builds you archived to send out; keep the ones whose crash reports you may still need to read.',
    sure: 'check',
    action: 'trash',
    places: ['Library/Developer/Xcode/Archives'],
    usedBy: ['com.apple.dt.Xcode'],
  },
  {
    id: 'package-caches',
    title: 'Package Caches',
    why: 'Packages developer tools downloaded once, downloaded again when a project needs them.',
    sure: 'likely',
    action: 'trash',
    places: ['.npm/_cacache', '.gradle/caches', '.cargo/registry/cache'],
    whole: true,
  },
  {
    id: 'ios-backups',
    title: 'iPhone and iPad Backups',
    why: 'Backups of your devices. Only listed: remove them in Finder, with the device’s Manage Backups.',
    sure: 'check',
    action: 'list',
    places: ['Library/Application Support/MobileSync/Backup'],
    private: true,
  },
  {
    id: 'old-downloads',
    title: 'Old Downloads',
    why: 'Files in Downloads not changed for a while. They may be yours to keep, so look first.',
    sure: 'check',
    action: 'trash',
    places: ['Downloads'],
    aged: true,
  },
  {
    id: 'trash',
    title: 'Trash',
    why: 'What is in the Trash already. Empty it to win the space back.',
    sure: 'sure',
    action: 'empty',
    places: ['.Trash'],
    whole: true,
    private: true,
  },
];

/** The rule with this id. */
export function tidyRule(id: TidyRuleId): TidyRule {
  const rule = TIDY_RULES.find((one) => one.id === id);
  if (!rule) throw new Error('There’s no such rule');
  return rule;
}

/** The ages Downloads may be chosen older than, in days, and the one
 *  chosen until the person picks another. */
export const DOWNLOAD_AGES = [30, 90, 180, 365] as const;
export const DEFAULT_DOWNLOAD_AGE = 90;

/** A chosen age as it is, when it is one of those offered; else the
 *  default. Every argument is untrusted. */
export function downloadAge(value: unknown): number {
  return DOWNLOAD_AGES.find((one) => one === value) ?? DEFAULT_DOWNLOAD_AGE;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a download is older than the chosen age. Its age runs from the
 * later of when it was made on this Mac and when it was last changed: a
 * file downloaded today may carry the date the server gave it, which is no
 * reason to call it old. A time in the future counts as now.
 */
export function oldEnough(
  times: { modifiedMs: number; createdMs: number },
  now: number,
  days: number,
): boolean {
  const newest = Math.max(times.modifiedMs, times.createdMs);
  if (!Number.isFinite(newest)) return false;
  return now - newest > days * DAY_MS;
}

/** An app to keep things for: one running now, or Offlane itself. */
export type KeptApp = Pick<RunningApp, 'bundleId' | 'path'>;

const lower = (text: string) => text.toLowerCase();

/** The name an app's bundle is known by: "Maker Notes" for
 *  "/Applications/Maker Notes.app". */
function bundleName(where: string): string {
  return /([^/]+)\.app\/?$/i.exec(where)?.[1] ?? '';
}

/** A name shorter than this is never matched by name alone: it is too
 *  likely to be another's. */
const SHORTEST_NAME = 3;

/** What an entry's name may end with after the bundle id it is named by. */
const SUFFIXES = ['.log', '.plist'];

/**
 * The running app an entry is named for, by its bundle id or one under it
 * ("com.maker.app.ShipIt" for "com.maker.app"), or by the app's name;
 * null if none. Names are matched whatever their case.
 */
export function keptFor(
  name: string,
  apps: readonly KeptApp[],
): KeptApp | null {
  const named = lower(name);
  const stem =
    SUFFIXES.map((one) =>
      named.endsWith(one) ? named.slice(0, -one.length) : '',
    ).find(Boolean) ?? named;
  for (const app of apps) {
    const id = lower(app.bundleId);
    if (id !== '' && (stem === id || stem.startsWith(`${id}.`))) return app;
    const own = lower(bundleName(app.path));
    if (own.length >= SHORTEST_NAME && named === own) return app;
  }
  return null;
}

/** Whether an app that uses a whole place runs now. */
export function placeInUse(
  rule: Pick<TidyRule, 'usedBy'>,
  apps: readonly KeptApp[],
): boolean {
  const users = (rule.usedBy ?? []).map(lower);
  return apps.some(({ bundleId }) => users.includes(lower(bundleId)));
}

/** Why something found is kept as it is, or null if it may go. */
export type KeptReason = 'running' | 'apps-unknown' | null;

/**
 * Whether one entry a rule found is kept, and why: an app that runs may be
 * using it, or which apps run can't be told, so none of what apps use may
 * go. `apps` is null where the running apps can't be read.
 */
export function keptReason(
  rule: Pick<TidyRule, 'keptForRunningApps' | 'usedBy'>,
  name: string,
  apps: readonly KeptApp[] | null,
): KeptReason {
  const watched = rule.keptForRunningApps || (rule.usedBy?.length ?? 0) > 0;
  if (!watched) return null;
  if (apps === null) return 'apps-unknown';
  if (placeInUse(rule, apps)) return 'running';
  if (rule.keptForRunningApps && keptFor(name, apps)) return 'running';
  return null;
}

/** Whether an entry's name is one the scan ever lists: never hidden ones,
 *  nor one that could reach outside its folder. */
export function listable(name: string): boolean {
  return (
    name !== '' &&
    !name.startsWith('.') &&
    !name.includes('/') &&
    !name.includes('\0')
  );
}

/**
 * Whether a path is inside the home folder, below it and never the home
 * folder itself. Both are taken as they are: the scanner passes them with
 * links already resolved. A home folder of "/" has nothing inside it, as
 * the whole disk is never tidied.
 */
export function insideHome(home: string, where: string): boolean {
  const root = home.replace(/\/+$/, '');
  if (root === '' || !root.startsWith('/')) return false;
  if (where.split('/').some((part) => part === '..' || part === '.')) {
    return false;
  }
  return where.startsWith(`${root}/`) && where.length > root.length + 1;
}

/** One thing a scan found, as it is listed. Where it is stays in the core:
 *  it is named only by its id. */
export interface TidyItem {
  /** Names it in this scan only. */
  id: string;
  rule: TidyRuleId;
  /** Where it is, from the home folder, as the list shows it:
   *  "~/Library/Caches/com.maker.notes". */
  label: string;
  bytes: number;
  /** False where not all of it could be counted. */
  whole: boolean;
  /** When it was last changed, in ms. */
  modifiedAt: number;
  kept: KeptReason;
  /** Ticked to go as the list first shows it. */
  ticked: boolean;
}

/** What may be done with one thing found: whether it may be ticked, and
 *  why not. */
export function movable(
  rule: Pick<TidyRule, 'action'>,
  item: Pick<TidyItem, 'kept'>,
): boolean {
  return rule.action === 'trash' && item.kept === null;
}

/** Whether a thing found is ticked to go as the list first shows it: only
 *  those we are sure of, and only those that may go. */
export function tickedAtFirst(
  rule: Pick<TidyRule, 'action' | 'sure'>,
  item: Pick<TidyItem, 'kept'>,
): boolean {
  return movable(rule, item) && rule.sure === 'sure';
}

/** Why a thing found can't go, as a sentence; null if it can. */
export function moveRefusal(
  rule: Pick<TidyRule, 'action'>,
  item: Pick<TidyItem, 'kept'>,
): string | null {
  if (rule.action === 'list') return 'Backups are only listed here';
  if (rule.action === 'empty') return 'The Trash is emptied, not moved';
  if (item.kept === 'running') return 'An app that’s open may be using it';
  if (item.kept === 'apps-unknown') {
    return 'Which apps are open can’t be told on this Mac';
  }
  return null;
}

/** A place a rule looks in, as the list shows it. */
export const placeLabel = (place: string) => `~/${place}`;

/** One thing found, as the list shows where it is. */
export const itemLabel = (place: string, name: string) => `~/${place}/${name}`;

/** How sure we are, as the list says it. */
export function sureText(sure: TidySure): string {
  switch (sure) {
    case 'sure':
      return 'Safe to remove';
    case 'likely':
      return 'Usually safe to remove';
    case 'check':
      return 'Look before removing';
  }
}

/** Why a kept thing stays, as its row says it. */
export function keptText(kept: KeptReason): string | null {
  switch (kept) {
    case 'running':
      return 'Kept: an app that’s open may be using it.';
    case 'apps-unknown':
      return 'Kept: which apps are open can’t be told.';
    case null:
      return null;
  }
}

/** A size as the list says it: "248 MB"; "At least 1.2 GB" where not all
 *  of it could be counted. */
export const tidySize = (bytes: number, whole: boolean) =>
  whole ? sizeText(bytes) : `At least ${sizeText(bytes)}`;

/** How a rule's places were when they were read. `found`: something was
 *  there. `empty`: nothing was, or they aren't there. `blocked`: macOS
 *  wouldn't let them be read. */
export type TidyGroupState = 'found' | 'empty' | 'blocked';

/** One rule's part of a scan, as its section heads it. */
export interface TidyGroup {
  rule: TidyRuleId;
  title: string;
  why: string;
  sure: TidySure;
  action: TidyAction;
  state: TidyGroupState;
  count: number;
  bytes: number;
  whole: boolean;
  /** Of those, what may go now. */
  movableBytes: number;
}

/**
 * Which state a rule's places add up to: blocked if one couldn't be read
 * and nothing was found in another, so what is shown is never half a
 * section without a word.
 */
export function groupState(
  places: readonly ('found' | 'empty' | 'blocked')[],
): TidyGroupState {
  if (places.includes('found')) return 'found';
  if (places.includes('blocked')) return 'blocked';
  return 'empty';
}

/** What Full Disk Access is for, said where a private place couldn't be
 *  read. `app` is the app macOS holds responsible. */
export function fullDiskAccessText(app: string): string {
  return `macOS keeps your device backups and the Trash private. To see them here, turn on Full Disk Access for ${app} in System Settings › Privacy & Security › Full Disk Access. Nothing else needs it.`;
}

/** Whether a scan should explain Full Disk Access: a private place was
 *  kept from it. */
export const needsFullDiskAccess = (groups: readonly TidyGroup[]) =>
  groups.some(
    ({ rule, state }) => state === 'blocked' && tidyRule(rule).private === true,
  );

/** What ↵ is asked again for: how many things go to the Trash, and their
 *  size. */
export function trashQuestion(count: number, bytes: number): string {
  const items =
    count === 1 ? '1 item' : `${count.toLocaleString('en-GB')} items`;
  return `Move ${items} (${sizeText(bytes)}) to the Trash? ↵ again`;
}

/** What is said once done: what went, what couldn't, and that the space
 *  comes back once the Trash is emptied. */
export function movedText(moved: number, left: number, bytes: number): string {
  const went =
    moved === 0
      ? 'Nothing was moved to the Trash.'
      : moved === 1
        ? `1 item (${sizeText(bytes)}) was moved to the Trash.`
        : `${moved.toLocaleString('en-GB')} items (${sizeText(bytes)}) were moved to the Trash.`;
  const stayed =
    left === 0
      ? ''
      : left === 1
        ? ' 1 couldn’t be moved.'
        : ` ${left.toLocaleString('en-GB')} couldn’t be moved.`;
  const empty = moved === 0 ? '' : ' Empty the Trash to win the space back.';
  return `${went}${stayed}${empty}`;
}

/** A scan's answer: one group for each rule, and what they add up to. The
 *  things found are read a page at a time with `items`. */
export interface TidyReport {
  scannedAt: number;
  /** The age, in days, Downloads were found older than. */
  downloadAge: number;
  groups: TidyGroup[];
  count: number;
  bytes: number;
  /** What may go now, of that. */
  movableBytes: number;
  /** Said when a private place was kept from the scan; null otherwise. */
  fullDiskAccess: string | null;
}

/** A page of what a scan found, biggest first within each rule. */
export interface TidyPage {
  items: TidyItem[];
  total: number;
  /** Where the next page starts; null at the end. */
  next: number | null;
}

/** What moving to the Trash did. */
export interface TidyMoved {
  moved: number;
  left: number;
  bytes: number;
  text: string;
}
