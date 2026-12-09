// SPDX-License-Identifier: GPL-3.0-or-later
// Shelve Everything and Restore: the apps that run are put away, with where
// their windows were and the tabs their browsers had open, and later opened
// again just so. Only the rules are here: which apps are shelved, what the
// shelf holds and how it is read back, the scripts that read and reopen a
// browser's tabs, which tabs still need reopening, and when an app opened
// again is ready for its windows to be put back. The core reads the Mac,
// keeps the shelf and does the rest. No Electron, Node or React imports, so
// every face and the unit tests load it.
import { FINDER_BUNDLE_ID, type RunningApp } from './appActions';
import { browserFor, type Family } from './browserTab';
import { isBundleId } from './clipboard';
import { type Rect, readRect } from '../windows/layout';

export const SHELVE_COMMAND = {
  id: 'command:shelve-everything',
  title: 'Shelve Everything',
  keywords: ['quit all apps', 'save session', 'put away', 'windows', 'tabs'],
  // Every app is asked to quit: a stray ↵ shouldn't do that.
  confirm: true,
} as const;

export const RESTORE_SHELF_COMMAND = {
  id: 'command:restore-shelf',
  title: 'Restore Shelved Session',
  keywords: ['reopen apps', 'bring back', 'windows', 'tabs', 'shelve'],
} as const;

export const SHELF_COMMAND = {
  id: 'command:shelf',
  title: 'Shelved Session',
  keywords: ['shelve', 'apps put away', 'what was open'],
} as const;

export const FORGET_SHELF_COMMAND = {
  id: 'command:forget-shelf',
  title: 'Forget Shelved Session',
  keywords: ['shelve', 'delete', 'clear'],
  // What was shelved can't be found again once it is gone.
  confirm: true,
} as const;

export const SHELF_COMMANDS = [
  SHELVE_COMMAND,
  RESTORE_SHELF_COMMAND,
  SHELF_COMMAND,
  FORGET_SHELF_COMMAND,
] as const;

/** The shelf's format, bumped with each change to it. */
export const SHELF_VERSION = 1;

/** The most kept of each: far more than anyone has open. */
export const MAX_SHELF_APPS = 100;
export const MAX_SHELF_WINDOWS = 50;
export const MAX_BROWSER_WINDOWS = 50;
export const MAX_WINDOW_TABS = 500;
export const MAX_SHELF_TABS = 2000;
export const MAX_URL = 4096;
const MAX_TITLE = 300;
const MAX_NAME = 120;
const MAX_PATH = 1024;

/** A browser's tab, by its address and its title. */
export interface ShelvedTab {
  url: string;
  title: string;
}

/** One of a browser's windows: its tabs in order, and which was in front. */
export interface ShelvedBrowserWindow {
  tabs: ShelvedTab[];
  /** The tab in front, from 0. */
  shown: number;
}

/** One of an app's windows, by its title, and where it was. */
export interface ShelvedWindow {
  title: string;
  frame: Rect;
}

/**
 * Why an app shelved still runs. `edited`: it had unsaved changes and the
 * person chose to leave it open. `tabs`: it is a browser whose tabs
 * couldn't be read, so it was left open rather than lose them. `refused`:
 * it was asked to quit and didn't.
 */
export type LeftOpen = 'edited' | 'tabs' | 'refused';

const LEFT_OPEN: readonly LeftOpen[] = ['edited', 'tabs', 'refused'];

export const LEFT_OPEN_TITLES: Record<LeftOpen, string> = {
  edited: 'Left open: it has unsaved changes',
  tabs: 'Left open: its tabs couldn’t be read',
  refused: 'Didn’t quit',
};

export interface ShelvedApp {
  bundleId: string;
  /** Its name, to show. */
  name: string;
  /** Its .app bundle, where it was, to open it again by. */
  path: string;
  /** Hidden, as ⌘H hides it. */
  hidden: boolean;
  windows: ShelvedWindow[];
  /** A browser's windows and their tabs; only for a browser whose tabs
   *  were read. */
  tabs?: ShelvedBrowserWindow[];
  /** Why it still runs, if it does. */
  open?: LeftOpen;
}

/** Everything put away at once. */
export interface Shelf {
  v: typeof SHELF_VERSION;
  /** When it was shelved. */
  at: number;
  /** The app that was in front, by bundle id; empty if none of these. */
  front: string;
  apps: ShelvedApp[];
}

// ---- Which apps are shelved

/** An app to be shelved: every copy of it that runs, as one. */
export interface ShelfCandidate {
  bundleId: string;
  name: string;
  path: string;
  pids: number[];
  hidden: boolean;
  front: boolean;
}

const isText = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.length <= most && !/[\p{Cc}]/u.test(value);

/** An app's bundle: a whole path to a .app, on one line. */
export const isAppPath = (value: unknown): value is string =>
  isText(value, MAX_PATH) &&
  value.startsWith('/') &&
  /\.app$/i.test(value) &&
  !value.split('/').includes('..');

/** An app's name from its bundle: "/Applications/Mail.app" is "Mail". */
const nameFromPath = (where: string) =>
  where.slice(where.lastIndexOf('/') + 1).replace(/\.app$/i, '');

/**
 * The apps to shelve, from those macOS says run: only those with a Dock
 * icon (`regular`, by process id), a bundle id and a bundle to open again.
 * Finder is never shelved, as it can't be quit, and neither is Offlane
 * itself (`own`). An app with several copies is one, with all of them. In
 * the order macOS listed them.
 */
export function shelfCandidates(
  running: readonly RunningApp[],
  regular: ReadonlySet<number>,
  own: string,
  nameOf: (bundleId: string) => string | null = () => null,
): ShelfCandidate[] {
  const found = new Map<string, ShelfCandidate>();
  for (const app of running) {
    const { pid, bundleId, path } = app;
    if (!regular.has(pid) || !isBundleId(bundleId) || !isAppPath(path)) {
      continue;
    }
    if (bundleId === own || bundleId === FINDER_BUNDLE_ID) continue;
    const same = found.get(bundleId);
    if (same) {
      same.pids.push(pid);
      same.hidden &&= app.hidden;
      same.front ||= app.front;
      continue;
    }
    const named = nameOf(bundleId);
    found.set(bundleId, {
      bundleId,
      name:
        isText(named, MAX_NAME) && named.trim() ? named : nameFromPath(path),
      path,
      pids: [pid],
      hidden: app.hidden,
      front: app.front,
    });
  }
  return [...found.values()].slice(0, MAX_SHELF_APPS);
}

/** What a shelf is made from, beside the apps. */
export interface ShelfParts {
  /** The windows open, by bundle id, as readOpenWindows found them. */
  windows: readonly { bundleId: string; title: string; frame: Rect }[];
  /** Each browser's tabs, by bundle id, where they were read. */
  tabs: ReadonlyMap<string, ShelvedBrowserWindow[]>;
  /** The apps left open, and why. */
  open: ReadonlyMap<string, LeftOpen>;
  at: number;
}

/** The shelf of these apps, as they are now. */
export function shelfOf(
  apps: readonly ShelfCandidate[],
  { windows, tabs, open, at }: ShelfParts,
): Shelf {
  return {
    v: SHELF_VERSION,
    at,
    front: apps.find(({ front }) => front)?.bundleId ?? '',
    apps: apps.map((app): ShelvedApp => {
      const kept = tabs.get(app.bundleId);
      const left = open.get(app.bundleId);
      return {
        bundleId: app.bundleId,
        name: app.name,
        path: app.path,
        hidden: app.hidden,
        windows: windows
          .filter(({ bundleId }) => bundleId === app.bundleId)
          .slice(0, MAX_SHELF_WINDOWS)
          .map(({ title, frame }) => ({
            title: title.slice(0, MAX_TITLE),
            frame,
          })),
        ...(kept && { tabs: kept }),
        ...(left && { open: left }),
      };
    }),
  };
}

/** The shelf once the apps asked to quit have had their time: each that
 *  still runs (`running`, by bundle id) is listed as one that didn't. */
export function afterQuit(shelf: Shelf, running: ReadonlySet<string>): Shelf {
  return {
    ...shelf,
    apps: shelf.apps.map((app) =>
      !app.open && running.has(app.bundleId)
        ? { ...app, open: 'refused' as const }
        : app,
    ),
  };
}

/** The apps of a shelf asked to quit: those not left open on purpose. */
export const toQuit = (shelf: Shelf): ShelvedApp[] =>
  shelf.apps.filter(({ open }) => !open);

// ---- Reading a shelf back, which is checked as it is read

/** A tab's address, if it is one worth opening again: a web page or a
 *  file, not too long. Null for the browser's own pages and the rest. */
export function keepableUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'file:'].includes(url.protocol)) return null;
  return url.href.length <= MAX_URL ? url.href : null;
}

/** A title, said on one line, without marks that turn text around. */
export function plainTitle(value: string): string {
  const plain = value
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const kept = plain.slice(0, MAX_TITLE);
  // Never half of a character made of two.
  return (/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept).trim();
}

function readBrowserWindow(value: unknown): ShelvedBrowserWindow | null {
  if (!value || typeof value !== 'object') return null;
  const { tabs, shown } = value as Record<string, unknown>;
  if (!Array.isArray(tabs)) return null;
  const read: ShelvedTab[] = [];
  for (const tab of (tabs as unknown[]).slice(0, MAX_WINDOW_TABS)) {
    if (!tab || typeof tab !== 'object') continue;
    const { url, title } = tab as Record<string, unknown>;
    const kept = keepableUrl(url);
    if (!kept || typeof title !== 'string') continue;
    read.push({ url: kept, title: plainTitle(title) });
  }
  if (read.length === 0) return null;
  return {
    tabs: read,
    shown:
      Number.isSafeInteger(shown) &&
      (shown as number) >= 0 &&
      (shown as number) < read.length
        ? (shown as number)
        : 0,
  };
}

/** A browser's windows, with no more tabs in all than may be kept. */
function readBrowserWindows(value: unknown): ShelvedBrowserWindow[] {
  if (!Array.isArray(value)) return [];
  const read: ShelvedBrowserWindow[] = [];
  let count = 0;
  for (const one of (value as unknown[]).slice(0, MAX_BROWSER_WINDOWS)) {
    const window = readBrowserWindow(one);
    if (!window || count >= MAX_SHELF_TABS) continue;
    const tabs = window.tabs.slice(0, MAX_SHELF_TABS - count);
    count += tabs.length;
    read.push({
      tabs,
      shown: window.shown < tabs.length ? window.shown : 0,
    });
  }
  return read;
}

function readShelvedApp(value: unknown): ShelvedApp | null {
  if (!value || typeof value !== 'object') return null;
  const { bundleId, name, path, hidden, windows, tabs, open } = value as Record<
    string,
    unknown
  >;
  if (
    !isBundleId(bundleId) ||
    !isText(name, MAX_NAME) ||
    name.trim() === '' ||
    !isAppPath(path) ||
    !Array.isArray(windows)
  ) {
    return null;
  }
  const read: ShelvedWindow[] = [];
  for (const window of (windows as unknown[]).slice(0, MAX_SHELF_WINDOWS)) {
    if (!window || typeof window !== 'object') continue;
    const { title, frame } = window as Record<string, unknown>;
    const rect = readRect(frame);
    if (!rect || typeof title !== 'string') continue;
    read.push({ title: plainTitle(title), frame: rect });
  }
  // Only a browser that can be asked again has its tabs kept.
  const browser = Array.isArray(tabs) && browserFor(bundleId) !== null;
  return {
    bundleId,
    name,
    path,
    hidden: hidden === true,
    windows: read,
    ...(browser && { tabs: readBrowserWindows(tabs) }),
    ...(LEFT_OPEN.includes(open as LeftOpen) && { open: open as LeftOpen }),
  };
}

/** A shelf as it was kept, made sound: each app once, every window and
 *  tab whole, and no more than there may be. Null if it isn't one, or
 *  holds no app. Never throws. */
export function readShelf(value: unknown): Shelf | null {
  if (!value || typeof value !== 'object') return null;
  const { v, at, front, apps } = value as Record<string, unknown>;
  if (
    v !== SHELF_VERSION ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    at < 0 ||
    !Array.isArray(apps)
  ) {
    return null;
  }
  const seen = new Set<string>();
  const read: ShelvedApp[] = [];
  let tabs = 0;
  for (const one of (apps as unknown[]).slice(0, MAX_SHELF_APPS)) {
    const app = readShelvedApp(one);
    if (!app || seen.has(app.bundleId)) continue;
    seen.add(app.bundleId);
    // No more tabs in all than one browser may have.
    if (app.tabs) {
      app.tabs = readBrowserWindows(trimTabs(app.tabs, MAX_SHELF_TABS - tabs));
      tabs += countTabs(app.tabs);
    }
    read.push(app);
  }
  if (read.length === 0) return null;
  return {
    v: SHELF_VERSION,
    at,
    front: isBundleId(front) && seen.has(front) ? front : '',
    apps: read,
  };
}

/** The first `most` tabs of these windows. */
function trimTabs(
  windows: readonly ShelvedBrowserWindow[],
  most: number,
): ShelvedBrowserWindow[] {
  const kept: ShelvedBrowserWindow[] = [];
  let left = Math.max(0, most);
  for (const window of windows) {
    if (left === 0) break;
    const tabs = window.tabs.slice(0, left);
    left -= tabs.length;
    kept.push({ tabs, shown: window.shown < tabs.length ? window.shown : 0 });
  }
  return kept;
}

const countTabs = (windows: readonly ShelvedBrowserWindow[]) =>
  windows.reduce((sum, { tabs }) => sum + tabs.length, 0);

/** The shelf as it is kept: JSON, in the order of its fields above. */
export const writeShelf = (shelf: Shelf): string => JSON.stringify(shelf);

// ---- A browser's tabs, read and reopened through AppleScript

// Each tab is four fields, each ended by a NUL, the one character none of
// them can hold: its window's place, whether it is the tab in front, its
// address and its title. A window with no tabs (a settings window) is
// passed over; so is a private one, whose tabs are never kept.
const SAFARI_TABS = (id: string) => `tell application id "${id}"
  set found to ""
  set w to 0
  repeat with oneWindow in (every window)
    set w to w + 1
    try
      set shown to index of current tab of oneWindow
      set t to 0
      repeat with oneTab in (every tab of oneWindow)
        set t to t + 1
        set address to URL of oneTab
        if address is not missing value then
          set heading to name of oneTab
          if heading is missing value then set heading to ""
          if t = shown then
            set flag to "1"
          else
            set flag to "0"
          end if
          set found to found & w & (character id 0) & flag & (character id 0) & address & (character id 0) & heading & (character id 0)
        end if
      end repeat
    end try
  end repeat
  return found
end tell`;

const CHROMIUM_TABS = (id: string) => `tell application id "${id}"
  set found to ""
  set w to 0
  repeat with oneWindow in (every window)
    set w to w + 1
    try
      if mode of oneWindow is not "incognito" then
        set shown to active tab index of oneWindow
        set t to 0
        repeat with oneTab in (every tab of oneWindow)
          set t to t + 1
          set address to URL of oneTab
          if address is not missing value then
            set heading to title of oneTab
            if heading is missing value then set heading to ""
            if t = shown then
              set flag to "1"
            else
              set flag to "0"
            end if
            set found to found & w & (character id 0) & flag & (character id 0) & address & (character id 0) & heading & (character id 0)
          end if
        end repeat
      end if
    end try
  end repeat
  return found
end tell`;

// The tabs to open are the script's arguments, never put into it: each
// window starts with the word "window" and the place of its tab to put in
// front, from 1, then its addresses. No address is that word: each has a
// scheme.
const SAFARI_REOPEN = (id: string) => `on run args
  tell application id "${id}"
    set w to missing value
    set shown to 0
    set wantShown to false
    repeat with arg in args
      set value to arg as text
      if value is "window" then
        if w is not missing value and shown > 0 then set current tab of w to tab shown of w
        set w to missing value
        set wantShown to true
      else if wantShown then
        set shown to value as integer
        set wantShown to false
      else if w is missing value then
        make new document with properties {URL:value}
        set w to front window
      else
        tell w to make new tab at end of tabs with properties {URL:value}
      end if
    end repeat
    if w is not missing value and shown > 0 then set current tab of w to tab shown of w
  end tell
end run`;

const CHROMIUM_REOPEN = (id: string) => `on run args
  tell application id "${id}"
    set w to missing value
    set shown to 0
    set wantShown to false
    repeat with arg in args
      set value to arg as text
      if value is "window" then
        if w is not missing value and shown > 0 then set active tab index of w to shown
        set w to missing value
        set wantShown to true
      else if wantShown then
        set shown to value as integer
        set wantShown to false
      else if w is missing value then
        set w to make new window
        set URL of active tab of w to value
      else
        make new tab at end of tabs of w with properties {URL:value}
      end if
    end repeat
    if w is not missing value and shown > 0 then set active tab index of w to shown
  end tell
end run`;

const TABS: Record<Family, (id: string) => string> = {
  safari: SAFARI_TABS,
  chromium: CHROMIUM_TABS,
};

const REOPEN: Record<Family, (id: string) => string> = {
  safari: SAFARI_REOPEN,
  chromium: CHROMIUM_REOPEN,
};

/** A browser's scripts, by its bundle id: one that reads every tab, and
 *  one that opens tabs again. Null for an app that isn't a browser that
 *  can be asked. Made only from browserTab.ts's table: nothing kept or
 *  typed goes in them. */
export function tabScripts(
  bundleId: string,
): { name: string; read: string; reopen: string } | null {
  const browser = browserFor(bundleId);
  if (!browser) return null;
  return {
    name: browser.name,
    // browserFor answers only for an id in its own table, which this is.
    read: TABS[browser.family](bundleId),
    reopen: REOPEN[browser.family](bundleId),
  };
}

/** What the read script answered, as windows of tabs. Tabs that aren't
 *  worth opening again are left out, and windows left with none. */
export function readTabs(output: string): ShelvedBrowserWindow[] {
  const fields = output.split('\0');
  const windows = new Map<string, { tabs: ShelvedTab[]; shown: number }>();
  for (let at = 0; at + 3 < fields.length; at += 4) {
    const [place, flag, address, title] = fields.slice(at, at + 4);
    const url = keepableUrl(address);
    const key = place.trim();
    if (!url || !/^\d{1,4}$/.test(key)) continue;
    const window = windows.get(key) ?? { tabs: [], shown: -1 };
    windows.set(key, window);
    if (flag.trim() === '1' && window.shown < 0) {
      window.shown = window.tabs.length;
    }
    window.tabs.push({ url, title: plainTitle(title) });
  }
  return readBrowserWindows(
    [...windows.values()].map(({ tabs, shown }) => ({
      tabs,
      shown: Math.max(shown, 0),
    })),
  );
}

/**
 * The tabs still to open, of those shelved, once a browser is open again:
 * each address open already, anywhere in it, counts against one shelved,
 * so a browser that put its own windows back gets none twice. Windows left
 * with no tab are left out; the tab in front stays the one that was, or
 * the first if it is open already.
 */
export function tabsToOpen(
  shelved: readonly ShelvedBrowserWindow[],
  open: readonly ShelvedBrowserWindow[],
): ShelvedBrowserWindow[] {
  const there = new Map<string, number>();
  for (const { tabs } of open) {
    for (const { url } of tabs) there.set(url, (there.get(url) ?? 0) + 1);
  }
  const left: ShelvedBrowserWindow[] = [];
  for (const window of shelved) {
    const tabs: ShelvedTab[] = [];
    let shown = 0;
    window.tabs.forEach((tab, place) => {
      const count = there.get(tab.url) ?? 0;
      if (count > 0) {
        there.set(tab.url, count - 1);
        return;
      }
      if (place === window.shown) shown = tabs.length;
      tabs.push(tab);
    });
    if (tabs.length > 0) left.push({ tabs, shown });
  }
  return left;
}

/** The most the reopening script's arguments take, in all: macOS allows a
 *  program about 1 MB of them. */
export const MAX_REOPEN_BYTES = 512 * 1024;

/** The reopening script's arguments for these windows, as it reads them;
 *  tabs past what may be passed at once are left out. */
export function reopenArgs(windows: readonly ShelvedBrowserWindow[]): string[] {
  const args: string[] = [];
  let bytes = 0;
  for (const { tabs, shown } of windows) {
    const head = ['window', String(shown + 1)];
    const urls: string[] = [];
    for (const { url } of tabs) {
      const size = url.length + 1;
      if (bytes + size + 16 > MAX_REOPEN_BYTES) break;
      bytes += size;
      urls.push(url);
    }
    if (urls.length === 0) break;
    // The tab in front may have been one left out.
    if (shown >= urls.length) head[1] = '1';
    bytes += 16;
    args.push(...head, ...urls);
    if (urls.length < tabs.length) break;
  }
  return args;
}

// ---- Putting windows back

/** How many looks in a row an app's windows must stay as many for it to
 *  count as done opening them. */
export const STEADY_LOOKS = 4;

/**
 * Whether an app opened again is ready for its windows to be put back: it
 * has as many as were shelved, or it has some and their number has stayed
 * the same for STEADY_LOOKS looks, as an app that restores fewer windows
 * than it had never gets to as many.
 */
export const windowsSettled = (
  count: number,
  wanted: number,
  steady: number,
): boolean => count >= wanted || (count > 0 && steady >= STEADY_LOOKS);

/** Whether a browser has done opening its own windows, for its tabs to be
 *  compared with those shelved: none at all counts too, once steady. */
export const browserSettled = (steady: number): boolean =>
  steady >= STEADY_LOOKS;

// ---- Saying what is on the shelf

const count = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

/** "3 windows, 14 tabs", for one app shelved. */
export function appLine(app: ShelvedApp): string {
  const parts = [count(app.windows.length, 'window', 'windows')];
  if (app.tabs) parts.push(count(countTabs(app.tabs), 'tab', 'tabs'));
  return app.open
    ? `${parts.join(', ')}. ${LEFT_OPEN_TITLES[app.open]}`
    : parts.join(', ');
}

/** What a shelf holds, in all. */
export function shelfTotals(shelf: Shelf): {
  apps: number;
  windows: number;
  tabs: number;
  open: string[];
} {
  return {
    apps: shelf.apps.length,
    windows: shelf.apps.reduce((sum, app) => sum + app.windows.length, 0),
    tabs: shelf.apps.reduce((sum, app) => sum + countTabs(app.tabs ?? []), 0),
    open: shelf.apps.filter(({ open }) => open).map(({ name }) => name),
  };
}

/** "Mail", "Mail and Pages", "Mail, Pages and 3 more". */
export function namesLine(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/** What shelving says once the apps have had their time to quit. */
export function shelvedLine(shelf: Shelf): string {
  const { apps, open } = shelfTotals(shelf);
  const shelved = `Shelved ${count(apps, 'app', 'apps')}`;
  if (open.length === 0) return shelved;
  return `${shelved}. Still open: ${namesLine(open)}`;
}
