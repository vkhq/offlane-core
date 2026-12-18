// SPDX-License-Identifier: GPL-3.0-or-later
// What this Mac still needs once an Offlane folder from another Mac is
// opened on it: what can't come in a folder, listed so the person can see
// it in one place. Toolkits to download, the permissions the tweaks that
// are on are waiting for, scripts to approve, folder rules to turn on,
// hotkeys another app holds, apps that aren't installed, and folders that
// aren't on this Mac.
//
// Each thing has one button, and nothing is done until it is pressed: the
// list only says what is missing and which way to put it right. It is
// worked out again each time it is asked for, from how things are then, so
// what was done drops off it by itself.
//
// Decided here from plain facts, which the core gathers from each part
// that owns them. No Electron, Node or React imports: the app's pages read
// the words and the kinds.
import {
  DOUBLE_TAP_REFUSED,
  doubleTapOf,
  formatAccelerator,
} from '../launcher/hotkey';
import type { ToolkitId } from '../toolkits';
import { NEED_LABELS, needSettingsUrl } from '../tweaks/permissions';
import { TWEAK_NEEDS, type TweakNeed } from '../tweaks/types';

/** The kinds of thing listed, in the order they are listed. */
export const STILL_NEEDED_KINDS = [
  'toolkit',
  'permission',
  'script',
  'rule',
  'hotkey',
  'app',
  'folder',
] as const;
export type StillNeededKind = (typeof STILL_NEEDED_KINDS)[number];

/** What owns a folder that isn't on this Mac, so its button opens it. */
export type FolderOwner = 'rule' | 'recipe' | 'quicklink';

/**
 * What a thing's button does, for the face to carry out when it is
 * pressed. The core does none of it by itself.
 *
 * - `download`: calls `toolkits.install` with `{ id: toolkit }`.
 * - `open-settings`: opens System Settings at `url`, where macOS lets the
 *   person allow `need`.
 * - `review-script`: shows the script in the launcher, by its item id,
 *   where running it asks the person to approve what is in it first.
 * - `review-rule`: shows the rule, which can be tried and turned on there.
 * - `change-hotkey`: shows the item's hotkey in Settings, to choose
 *   another one.
 * - `find-app`: looks for the app by its bundle id, to install it.
 * - `choose-folder`: shows the rule, recipe or quicklink that names the
 *   folder, to choose one that is on this Mac.
 */
export type StillNeededPress =
  | { do: 'download'; toolkit: ToolkitId }
  | { do: 'open-settings'; need: TweakNeed; url: string }
  | { do: 'review-script'; itemId: string }
  | { do: 'review-rule'; ruleId: string }
  | { do: 'change-hotkey'; itemId: string }
  | { do: 'find-app'; bundleId: string }
  | { do: 'choose-folder'; owner: FolderOwner; id: string };

/** One thing this Mac still needs, with its button. */
export interface StillNeededItem {
  /** Stays the same for the same thing between asks, so a face can keep
   *  its place in the list. */
  key: string;
  kind: StillNeededKind;
  /** In Title Case where it is Offlane's own name for it; a person's own
   *  name as they wrote it. */
  title: string;
  /** One plain sentence. */
  detail: string;
  /** The button's words, in Title Case. */
  label: string;
  press: StillNeededPress;
  /** A toolkit's download, in bytes, where it is known. */
  size?: number;
  /** Its button was pressed and the work is under way: a toolkit being
   *  downloaded. A face shows it without its button. */
  busy?: true;
}

/** What `folder.stillNeeded` answers: one page of the list. */
export interface StillNeededPage {
  items: StillNeededItem[];
  /** How many there are in all. */
  total: number;
  /** Given for the next page, while there is one. */
  next?: string;
  /** The scripts the Offlane folder in use holds that stay off on this Mac
   *  because Script Commands are off here, by their files' names, sorted:
   *  no path and nothing they hold. The same on every page; left out where
   *  there are none, or Script Commands are on. Turning Script Commands on
   *  is the person's own choice, so none of them has a button. */
  scriptsOff?: string[];
}

/** The whole list as it is gathered, before it is cut into pages. */
export interface StillNeededGathered {
  items: StillNeededItem[];
  /** As `StillNeededPage.scriptsOff`; never empty. */
  scriptsOff?: string[];
}

/** The most items on one page, and the number given when none is asked. */
export const MAX_STILL_NEEDED_PAGE = 200;
export const STILL_NEEDED_PAGE = 50;

/** The most of each kind listed: far more than anyone has. */
export const MAX_OF_A_KIND = 500;

/** The longest title or name taken in from a part, in characters. */
const MAX_TEXT = 200;

// ---- The facts each part gives

/** A toolkit as its owner says it stands. */
export interface ToolkitFact {
  id: ToolkitId;
  name: string;
  installed: boolean;
  installing: boolean;
  /** The default download's size, in bytes; null where this Mac is
   *  offered none, which leaves nothing to download. */
  size: number | null;
}

/** A tweak as its owner says it stands. */
export interface TweakFact {
  title: string;
  on: boolean;
  /** What it needs that macOS doesn't allow now. */
  missing: readonly TweakNeed[];
  /** Set where it can't be on at all here, whatever is allowed. */
  error?: string;
}

/** A script listed in the launcher whose content isn't approved here. */
export interface ScriptFact {
  itemId: string;
  title: string;
}

/** A folder rule as its owner says it stands. */
export interface RuleFact {
  id: string;
  /** Its recipe's name. */
  title: string;
  on: boolean;
  /** It was turned on on this Mac before: one that is off since is the
   *  person's own choice. */
  wasOn: boolean;
  /** It stopped itself, which its own row says. */
  stopped: boolean;
  /** Whether the folder it watches, and the one it moves files to, if
   *  any, are on this Mac. */
  foldersHere: boolean;
}

/** An item's hotkey as the launcher holds it. */
export interface HotkeyFact {
  itemId: string;
  title: string;
  hotkey: string;
  /** Whether macOS gave it: false where another app holds it. */
  given: boolean;
}

/** An app named by something kept here that isn't installed. */
export interface AppFact {
  bundleId: string;
  /** Its name where something kept here says it; the bundle id if not. */
  name: string;
  /** What names it: pinned, given an alias or hotkey, or a quicklink
   *  opening in it. */
  by: 'item' | 'quicklink';
}

/** A folder a rule, recipe or quicklink names that isn't on this Mac. */
export interface FolderFact {
  owner: FolderOwner;
  id: string;
  /** The rule's recipe, the recipe or the quicklink's name. */
  title: string;
}

/** Every fact the list is made from. A part that couldn't say gives
 *  nothing, and its kind is left out. */
export interface StillNeededFacts {
  toolkits?: readonly ToolkitFact[];
  /** The toolkits the tools this Mac's things use need. */
  toolkitsUsed?: ReadonlySet<ToolkitId>;
  tweaks?: readonly TweakFact[];
  scripts?: readonly ScriptFact[];
  rules?: readonly RuleFact[];
  hotkeys?: readonly HotkeyFact[];
  apps?: readonly AppFact[];
  folders?: readonly FolderFact[];
}

// ---- Deciding

/** The top folders macOS fills by reaching over the network as they are
 *  looked in. A folder a rule, recipe or quicklink names there isn't
 *  looked for: what was handed over in an Offlane folder must never make
 *  this Mac reach another computer. */
const REACHED_OVER_THE_NETWORK: ReadonlySet<string> = new Set([
  'net',
  'network',
  'home',
]);

/** Where macOS also shows the top of its startup disk's data, the folders
 *  it mounts over the network among them. */
const DATA_VOLUME = ['system', 'volumes', 'data'];

/** Whether `file` may be looked for on the disk: not in a folder macOS
 *  mounts over the network, whichever way it is reached. Names are
 *  compared in any case, as macOS's disks find them. */
export function mayLookFor(file: string): boolean {
  const parts = file
    .split('/')
    .filter((part) => part !== '' && part !== '.')
    .map((part) => part.toLowerCase());
  // A `..` could climb into one: such a path is never looked for.
  if (parts.includes('..')) return false;
  const data = DATA_VOLUME.every((name, i) => parts[i] === name);
  const top = parts[data ? DATA_VOLUME.length : 0];
  return top === undefined || !REACHED_OVER_THE_NETWORK.has(top);
}

/** A name taken in from a part, as one line, cut short where it is long.
 *  Something in it that can't be seen is dropped. */
export function plainName(text: unknown, fallback: string): string {
  if (typeof text !== 'string') return fallback;
  const one = text
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (one === '') return fallback;
  return one.length > MAX_TEXT ? `${one.slice(0, MAX_TEXT - 1)}…` : one;
}

/** Names joined as a person says them: "A", "A and B", "A, B and C",
 *  and the rest counted past three. */
export function namesWords(names: readonly string[]): string {
  const unique = [...new Set(names)];
  if (unique.length <= 1) return unique[0] ?? '';
  if (unique.length <= 3) {
    return `${unique.slice(0, -1).join(', ')} and ${unique[unique.length - 1]}`;
  }
  const rest = unique.length - 2;
  return `${unique.slice(0, 2).join(', ')} and ${rest.toLocaleString('en-GB')} more`;
}

function toolkitItems(
  toolkits: readonly ToolkitFact[],
  used: ReadonlySet<ToolkitId>,
): StillNeededItem[] {
  return toolkits.flatMap((toolkit): StillNeededItem[] => {
    // Nothing to download where none is offered here.
    if (toolkit.installed || !used.has(toolkit.id) || toolkit.size === null) {
      return [];
    }
    const name = plainName(toolkit.name, toolkit.id);
    return [
      {
        key: `toolkit:${toolkit.id}`,
        kind: 'toolkit',
        title: `${name} Toolkit`,
        detail: toolkit.installing
          ? 'Downloading now.'
          : 'Tools your recipes and settings use need it on this Mac.',
        label: 'Download',
        press: { do: 'download', toolkit: toolkit.id },
        ...(Number.isSafeInteger(toolkit.size) && toolkit.size >= 0
          ? { size: toolkit.size }
          : {}),
        ...(toolkit.installing ? { busy: true as const } : {}),
      },
    ];
  });
}

function permissionItems(tweaks: readonly TweakFact[]): StillNeededItem[] {
  const waiting = new Map<TweakNeed, string[]>();
  for (const tweak of tweaks) {
    if (!tweak.on || tweak.error) continue;
    for (const need of tweak.missing) {
      if (!TWEAK_NEEDS.includes(need)) continue;
      const names = waiting.get(need) ?? [];
      names.push(plainName(tweak.title, 'A tweak'));
      waiting.set(need, names);
    }
  }
  // In the order the tweaks list what they need.
  return TWEAK_NEEDS.flatMap((need): StillNeededItem[] => {
    const names = waiting.get(need);
    if (!names) return [];
    const count = new Set(names).size;
    return [
      {
        key: `permission:${need}`,
        kind: 'permission',
        title: NEED_LABELS[need],
        detail: `${namesWords(names)} ${count === 1 ? 'waits' : 'wait'} for it.`,
        label: 'Open System Settings',
        press: { do: 'open-settings', need, url: needSettingsUrl(need) },
      },
    ];
  });
}

function scriptItems(scripts: readonly ScriptFact[]): StillNeededItem[] {
  return scripts.map((script) => ({
    key: `script:${script.itemId}`,
    kind: 'script',
    title: plainName(script.title, 'A script'),
    detail: 'It runs on this Mac once you’ve looked at it and approved it.',
    label: 'Review',
    press: { do: 'review-script', itemId: script.itemId },
  }));
}

function ruleItems(rules: readonly RuleFact[]): StillNeededItem[] {
  return rules.flatMap((rule): StillNeededItem[] => {
    // A rule whose folder isn't here is listed with the folders, as that
    // is what must be put right first.
    if (rule.on || rule.wasOn || rule.stopped || !rule.foldersHere) return [];
    return [
      {
        key: `rule:${rule.id}`,
        kind: 'rule',
        title: plainName(rule.title, 'A folder rule'),
        detail: 'Folder rules arrive off. Turn it on when you’re ready.',
        label: 'Review',
        press: { do: 'review-rule', ruleId: rule.id },
      },
    ];
  });
}

function hotkeyItems(hotkeys: readonly HotkeyFact[]): StillNeededItem[] {
  return hotkeys.flatMap((hotkey): StillNeededItem[] => {
    if (hotkey.given) return [];
    const keys = formatAccelerator(hotkey.hotkey);
    return [
      {
        key: `hotkey:${hotkey.itemId}`,
        kind: 'hotkey',
        title: plainName(hotkey.title, 'An item'),
        // A double tap is heard only with Input Monitoring, which no other
        // app can hold.
        detail: doubleTapOf(hotkey.hotkey)
          ? `${DOUBLE_TAP_REFUSED}: ${keys}.`
          : `Another app is using ${keys}, or macOS refused it.`,
        label: 'Change Hotkey',
        press: { do: 'change-hotkey', itemId: hotkey.itemId },
      },
    ];
  });
}

function appItems(apps: readonly AppFact[]): StillNeededItem[] {
  // One app named by several things is listed once.
  const byId = new Map<string, AppFact[]>();
  for (const app of apps) {
    const all = byId.get(app.bundleId) ?? [];
    all.push(app);
    byId.set(app.bundleId, all);
  }
  return [...byId].map(([bundleId, all]) => {
    const named = all.find((one) => one.name !== bundleId) ?? all[0]!;
    const quicklink = all.some((one) => one.by === 'quicklink');
    const item = all.some((one) => one.by === 'item');
    return {
      key: `app:${bundleId}`,
      kind: 'app' as const,
      title: plainName(named.name, bundleId),
      detail:
        quicklink && !item
          ? 'A quicklink opens in it, but it isn’t installed on this Mac.'
          : 'You pinned it or gave it a shortcut, but it isn’t installed on this Mac.',
      label: 'Find App',
      press: { do: 'find-app' as const, bundleId },
    };
  });
}

const OWNER_WORDS: Readonly<Record<FolderOwner, string>> = {
  rule: 'This folder rule watches a folder that isn’t on this Mac.',
  recipe: 'This recipe saves to a folder that isn’t on this Mac.',
  quicklink: 'This quicklink opens something that isn’t on this Mac.',
};

function folderItems(folders: readonly FolderFact[]): StillNeededItem[] {
  return folders.map((folder) => ({
    key: `folder:${folder.owner}:${folder.id}`,
    kind: 'folder',
    title: plainName(folder.title, 'Untitled'),
    detail: OWNER_WORDS[folder.owner],
    label: 'Choose Folder',
    press: { do: 'choose-folder', owner: folder.owner, id: folder.id },
  }));
}

const kindOrder = (kind: StillNeededKind) => STILL_NEEDED_KINDS.indexOf(kind);

/**
 * Everything this Mac still needs, from the facts each part gave: by kind,
 * in the order of `STILL_NEEDED_KINDS`, then by title, each kind at most
 * `MAX_OF_A_KIND` long. The same facts always give the same list, and a
 * key is never listed twice.
 */
export function stillNeeded(facts: StillNeededFacts): StillNeededItem[] {
  const kinds: StillNeededItem[][] = [
    facts.toolkits && facts.toolkitsUsed
      ? toolkitItems(facts.toolkits, facts.toolkitsUsed)
      : [],
    permissionItems(facts.tweaks ?? []),
    scriptItems(facts.scripts ?? []),
    ruleItems(facts.rules ?? []),
    hotkeyItems(facts.hotkeys ?? []),
    appItems(facts.apps ?? []),
    folderItems(facts.folders ?? []),
  ];
  const seen = new Set<string>();
  const all: StillNeededItem[] = [];
  for (const items of kinds) {
    const sorted = [...items].sort(
      (a, b) =>
        kindOrder(a.kind) - kindOrder(b.kind) ||
        a.title.localeCompare(b.title, 'en-GB') ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
    let count = 0;
    for (const item of sorted) {
      if (seen.has(item.key) || count >= MAX_OF_A_KIND) continue;
      seen.add(item.key);
      all.push(item);
      count += 1;
    }
  }
  return all;
}

/**
 * The names of the scripts left off, as they are given: each as one line,
 * each once, in order, at most `MAX_OF_A_KIND`. Null where none is left,
 * as the answer leaves its field out then.
 */
export function scriptsOffNames(names: readonly unknown[]): string[] | null {
  const plain = new Set<string>();
  for (const name of names) {
    const one = plainName(name, '');
    if (one !== '') plain.add(one);
  }
  if (plain.size === 0) return null;
  return [...plain]
    .sort((a, b) => a.localeCompare(b, 'en-GB') || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_OF_A_KIND);
}

/** Where a page starts, read from a cursor as untrusted; null where it
 *  isn't one this gave. */
export function readStillNeededCursor(cursor: unknown): number | null {
  if (cursor === undefined) return 0;
  if (typeof cursor !== 'string' || !/^\d{1,6}$/.test(cursor)) return null;
  return Number(cursor);
}

/** One page of the list, from `start`, at most `limit` long, with the
 *  scripts left off on every page. */
export function stillNeededPage(
  items: readonly StillNeededItem[],
  start: number,
  limit: number = STILL_NEEDED_PAGE,
  scriptsLeftOff: readonly unknown[] = [],
): StillNeededPage {
  const scriptsOff = scriptsOffNames(scriptsLeftOff);
  const size = Math.max(1, Math.min(MAX_STILL_NEEDED_PAGE, Math.floor(limit)));
  const from = Math.max(0, Math.min(items.length, start));
  const page = items.slice(from, from + size);
  const end = from + page.length;
  return {
    items: page,
    total: items.length,
    ...(end < items.length ? { next: String(end) } : {}),
    ...(scriptsOff ? { scriptsOff } : {}),
  };
}
