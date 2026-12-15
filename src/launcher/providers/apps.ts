// The installed apps, for the launcher to open: found in the usual app
// folders and through Spotlight, named from each bundle's Info.plist, and
// cached in userData/launcher/apps-index.json so a launch has them at once.
// The cache is refreshed in the background and when an app folder changes.
// No Electron import, so unit tests can load it.
import { execFile } from 'node:child_process';
import { type FSWatcher, watch } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { inAskedFolder } from '../../../shared/launcher/askedFolders';
import { JsonFile } from '../../storage/json-file';

/** One installed app. */
export interface AppEntry {
  /** CFBundleIdentifier; the path for the rare bundle with none. */
  bundleId: string;
  /** The .app bundle. */
  path: string;
  /** What it's called: the name Finder shows (Spotlight's display name,
   *  localised: "Find My"), else CFBundleDisplayName, CFBundleName, or the
   *  file name without .app. */
  name: string;
  /** The others of those, where they differ ("Code" for Visual Studio
   *  Code): matched too. */
  altNames: string[];
  /** When its Info.plist last changed (ms): changes when the app updates,
   *  so its icon is made again. */
  mtime: number;
  /** Its icon file (CFBundleIconFile, in Contents/Resources), if it names
   *  one: nearly every app does. */
  iconFile?: string;
}

/** A folder of apps. With depth 1, plain folders inside it are looked in
 *  too, as apps installed in a folder of their own ("/Applications/Python
 *  3.12/IDLE.app"). */
export interface ScanRoot {
  dir: string;
  depth: 0 | 1;
}

/** Reads an Info.plist: its top-level keys, or null if it can't be read. */
export type ReadPlist = (plistPath: string) => Promise<unknown>;

/** A bundle Spotlight knows, with the name Finder shows for it. */
export interface FoundBundle {
  path: string;
  displayName?: string;
}

export interface ScanOptions {
  /** How Info.plist is read; plutil by default. */
  readPlist?: ReadPlist;
  /** More bundles to consider, and the names Finder shows: found by
   *  Spotlight by default. */
  findBundles?: () => Promise<FoundBundle[]>;
  /** Single apps outside the scanned folders, always included. */
  extraApps?: string[];
  /** Bundle ids never listed: Offlane's own. */
  excludeBundleIds?: string[];
  /** The person's home folder, for the folders macOS asks about. */
  home?: string;
}

/** Where apps are installed: the folders a scan looks in. */
export function defaultRoots(home = homedir()): ScanRoot[] {
  return [
    { dir: '/Applications', depth: 1 },
    { dir: '/Applications/Utilities', depth: 0 },
    { dir: '/System/Applications', depth: 0 },
    { dir: '/System/Applications/Utilities', depth: 0 },
    { dir: path.join(home, 'Applications'), depth: 1 },
    { dir: '/System/Library/CoreServices/Applications', depth: 0 },
  ];
}

/** Finder lives with a hundred background agents in CoreServices, so it's
 *  added by name rather than by scanning that folder. */
export const DEFAULT_EXTRA_APPS = ['/System/Library/CoreServices/Finder.app'];

/** How many Info.plists are read at once. */
const PLIST_CONCURRENCY = 8;

/**
 * Every app in `roots`, plus those Spotlight knows that look like real
 * apps, one per bundle id, sorted by name. Bundles inside another app,
 * helpers, services and the like are left out (see `isExcluded`). Folders
 * that don't exist and bundles that can't be read are skipped.
 */
export async function scanApps(
  roots: ScanRoot[],
  options: ScanOptions = {},
): Promise<AppEntry[]> {
  const {
    readPlist = readPlistWithPlutil,
    findBundles = findBundlesWithSpotlight,
    extraApps = [],
    excludeBundleIds = [],
    home = homedir(),
  } = options;

  const fromRoots = (await Promise.all(roots.map(listRoot))).flat();
  const found = await findBundles().catch(() => [] as FoundBundle[]);
  const shownNames = new Map(
    found.flatMap((bundle) =>
      bundle.displayName ? [[bundle.path, bundle.displayName] as const] : [],
    ),
  );
  // In order of preference: when two bundles share an id, the first is
  // kept, so an app in a scanned folder beats a stray copy elsewhere. One
  // Spotlight found in Downloads, on the Desktop or on another disk isn't
  // read: its Info.plist would have macOS ask the person for that folder
  // as Offlane starts, for an app that isn't installed.
  const paths = [
    ...new Set([
      ...fromRoots,
      ...extraApps,
      ...found
        .map((bundle) => bundle.path)
        .filter((bundle) => !isStray(bundle) && !inAskedFolder(bundle, home)),
    ]),
  ].filter((bundle) => !isExcluded(bundle));

  const read = await mapLimit(paths, PLIST_CONCURRENCY, (bundle) =>
    readEntry(bundle, readPlist, shownNames.get(bundle)),
  );
  const excluded = new Set(excludeBundleIds);
  const byId = new Map<string, AppEntry>();
  for (const entry of read) {
    if (entry && !excluded.has(entry.bundleId) && !byId.has(entry.bundleId)) {
      byId.set(entry.bundleId, entry);
    }
  }
  return [...byId.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path),
  );
}

/** The .app bundles directly in a root, and with depth 1 those one folder
 *  further down. */
async function listRoot(root: ScanRoot): Promise<string[]> {
  const apps: string[] = [];
  const entries = await readdir(root.dir, { withFileTypes: true }).catch(
    () => [],
  );
  for (const entry of entries) {
    const full = path.join(root.dir, entry.name);
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.endsWith('.app')) apps.push(full);
    else if (root.depth === 1 && entry.isDirectory()) {
      const inner = await readdir(full, { withFileTypes: true }).catch(
        () => [],
      );
      for (const app of inner) {
        if (app.name.endsWith('.app') && !app.name.startsWith('.')) {
          apps.push(path.join(full, app.name));
        }
      }
    }
  }
  return apps;
}

/**
 * A bundle that isn't an app someone would open: one inside another app
 * (helpers, login items), a system service, part of a framework, a helper,
 * or something in the Trash.
 */
export function isExcluded(bundle: string): boolean {
  const parent = path.dirname(bundle);
  return (
    !bundle.endsWith('.app') ||
    /\.app(\/|$)/.test(parent) ||
    bundle.startsWith('/System/Library/Services/') ||
    bundle.includes('/PrivateFrameworks/') ||
    bundle.includes('/Helpers/') ||
    bundle.includes('/.Trash/')
  );
}

/**
 * A bundle Spotlight found that a person didn't install as an app: in a
 * Library folder (app support, caches, Xcode builds, system parts other
 * than the scanned ones) or in a project's node_modules.
 */
export function isStray(bundle: string): boolean {
  return bundle.includes('/Library/') || bundle.includes('/node_modules/');
}

/** One bundle's entry, from its Info.plist; null if it isn't an app to
 *  list or can't be read. */
async function readEntry(
  bundle: string,
  readPlist: ReadPlist,
  shownName?: string,
): Promise<AppEntry | null> {
  const plistPath = path.join(bundle, 'Contents', 'Info.plist');
  const [plist, info] = await Promise.all([
    readPlist(plistPath).catch(() => null),
    stat(plistPath).catch(() => null),
  ]);
  if (!plist || typeof plist !== 'object' || !info) return null;
  const keys = plist as Record<string, unknown>;
  const text = (key: string) => {
    const value = keys[key];
    return typeof value === 'string' ? clean(value) : '';
  };
  // A bundle of another kind (a plug-in, a framework) that ends in .app.
  // Finder's is FNDR.
  const kind = text('CFBundlePackageType');
  if (kind && kind !== 'APPL' && kind !== 'FNDR') return null;
  // Agents with no window and no Dock icon: there's nothing to open. Those
  // with an icon (menu bar apps) are kept.
  const background = yes(keys.LSUIElement) || yes(keys.LSBackgroundOnly);
  if (background && !text('CFBundleIconFile') && !text('CFBundleIconName')) {
    return null;
  }
  const fileName = clean(path.basename(bundle, '.app'));
  const names = [
    clean(shownName ?? ''),
    text('CFBundleDisplayName'),
    text('CFBundleName'),
    fileName,
  ];
  const name = names.find(Boolean) ?? fileName;
  const altNames: string[] = [];
  for (const other of names) {
    const seen = [name, ...altNames].some(
      (taken) => taken.toLowerCase() === other.toLowerCase(),
    );
    if (other && !seen) altNames.push(other);
  }
  // Only a file name is taken from the plist, so the icon is always read
  // from inside this bundle.
  const icon = path.basename(text('CFBundleIconFile'));
  const iconFile = icon
    ? path.join(
        bundle,
        'Contents',
        'Resources',
        icon.endsWith('.icns') ? icon : `${icon}.icns`,
      )
    : undefined;
  return {
    bundleId: text('CFBundleIdentifier') || bundle,
    path: bundle,
    name,
    altNames,
    mtime: Math.round(info.mtimeMs),
    ...(iconFile && { iconFile }),
  };
}

/** An app's version as Finder shows it ("17.4"), from its Info.plist; null
 *  if it can't be read or doesn't say. */
export async function appVersion(
  bundle: string,
  readPlist: ReadPlist = readPlistWithPlutil,
): Promise<string | null> {
  const plist = await readPlist(
    path.join(bundle, 'Contents', 'Info.plist'),
  ).catch(() => null);
  if (!plist || typeof plist !== 'object') return null;
  const keys = plist as Record<string, unknown>;
  for (const key of ['CFBundleShortVersionString', 'CFBundleVersion']) {
    const value = keys[key];
    // A line of sane length: it is shown as it is.
    if (typeof value === 'string' && clean(value) && value.length <= 64) {
      return clean(value).replace(/\s+/g, ' ');
    }
  }
  return null;
}

/** A name without the invisible direction marks some carry (WhatsApp's
 *  starts with U+200E) and without spaces around it. */
function clean(name: string): string {
  return name
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .trim();
}

/** A plist yes: true, 1, "1", "YES" or "true". */
function yes(value: unknown): boolean {
  if (value === true || value === 1) return true;
  return typeof value === 'string' && /^(1|yes|true)$/i.test(value.trim());
}

/** Runs `fn` on every item, at most `limit` at a time, keeping order. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

/** Runs a program (by absolute path, no shell) and gives its stdout. */
function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 10_000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

/** Every app bundle Spotlight has indexed, with the name Finder shows. */
async function findBundlesWithSpotlight(): Promise<FoundBundle[]> {
  const out = await run('/usr/bin/mdfind', [
    '-attr',
    'kMDItemDisplayName',
    "kMDItemContentType == 'com.apple.application-bundle'",
  ]);
  return parseSpotlightBundles(out);
}

/** mdfind -attr output: "<path>   kMDItemDisplayName = <name>" a line,
 *  "(null)" for no name. */
export function parseSpotlightBundles(out: string): FoundBundle[] {
  const bundles: FoundBundle[] = [];
  for (const line of out.split('\n')) {
    if (!line.startsWith('/')) continue;
    const match = /^(.*?\.app) {3}kMDItemDisplayName = (.*)$/.exec(line);
    if (!match) {
      bundles.push({ path: line });
      continue;
    }
    const [, bundlePath = '', name = ''] = match;
    const displayName =
      name === '(null)' ? '' : clean(name.replace(/\.app$/, ''));
    bundles.push(
      displayName ? { path: bundlePath, displayName } : { path: bundlePath },
    );
  }
  return bundles;
}

/**
 * An Info.plist's top-level keys, by plutil, which reads binary and XML
 * plists alike. JSON can't hold a plist's dates or data, so plutil refuses
 * a plist that has them (Stocks.app's does); that one is read as XML
 * instead, for its strings and booleans.
 */
export async function readPlistWithPlutil(plistPath: string): Promise<unknown> {
  try {
    return JSON.parse(
      await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath]),
    );
  } catch {
    const xml = await run('/usr/bin/plutil', [
      '-convert',
      'xml1',
      '-o',
      '-',
      plistPath,
    ]);
    return topLevelPlistValues(xml);
  }
}

/** The top-level string and boolean values of an XML plist's root dict;
 *  nested dicts and arrays are skipped. */
export function topLevelPlistValues(xml: string): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  const token =
    /<(\/?)(dict|array|key|string|true|false|integer|real|date|data)(\/?)>/g;
  let depth = 0;
  let key: string | null = null;
  for (let match = token.exec(xml); match; match = token.exec(xml)) {
    const [, closing, tag, selfClosing] = match;
    if (tag === 'dict' || tag === 'array') {
      if (selfClosing) {
        if (depth === 1) key = null;
        continue;
      }
      depth += closing ? -1 : 1;
      if (depth === 1 && closing) key = null; // a nested value ended
      continue;
    }
    if (closing || depth !== 1) continue;
    if (tag === 'true' || tag === 'false') {
      if (key !== null) values[key] = tag === 'true';
      key = null;
      continue;
    }
    if (selfClosing) {
      // <string/>: an empty value.
      if (key !== null && tag === 'string') values[key] = '';
      key = null;
      continue;
    }
    const end = xml.indexOf(`</${tag}>`, token.lastIndex);
    if (end < 0) break;
    const body = decodeXml(xml.slice(token.lastIndex, end));
    token.lastIndex = end + tag.length + 3;
    if (tag === 'key') key = body;
    else {
      if (key !== null && tag === 'string') values[key] = body;
      key = null;
    }
  }
  return values;
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** apps-index.json, version 1. */
interface AppIndexData {
  v: 1;
  apps: AppEntry[];
}

/** An entry read back from the cache, checked: the file is ours, but may
 *  be from an older version or damaged. */
function isAppEntry(value: unknown): value is AppEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.bundleId === 'string' &&
    typeof entry.path === 'string' &&
    entry.path.endsWith('.app') &&
    typeof entry.name === 'string' &&
    Array.isArray(entry.altNames) &&
    entry.altNames.every((alt) => typeof alt === 'string') &&
    typeof entry.mtime === 'number' &&
    (entry.iconFile === undefined || typeof entry.iconFile === 'string')
  );
}

/** How long after the last change in a watched folder a re-scan starts:
 *  an install writes many files. */
const RESCAN_DEBOUNCE_MS = 2000;

export interface AppIndexOptions {
  roots?: ScanRoot[];
  /** How a scan is done; scanApps over `roots` by default. */
  scan?: (roots: ScanRoot[]) => Promise<AppEntry[]>;
  /** Called after a scan changed the list. */
  onChange?: (apps: readonly AppEntry[]) => void;
}

/**
 * The app list the launcher searches: from the cache at once, then kept up
 * to date by `refresh()` and, once `watch()` is called, by re-scanning when
 * an app folder changes.
 */
export class AppIndex {
  private apps: AppEntry[];
  private readonly file: JsonFile<AppIndexData>;
  private readonly roots: ScanRoot[];
  private readonly scan: (roots: ScanRoot[]) => Promise<AppEntry[]>;
  private readonly onChange?: (apps: readonly AppEntry[]) => void;
  private watchers: FSWatcher[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The scan running now, and whether another is wanted after it. */
  private scanning: Promise<void> | null = null;
  private again = false;
  private closed = false;
  /** The cache was deleted: the next scan is saved even if it finds the
   *  same apps. */
  private unsaved = false;

  constructor(
    private readonly filePath: string,
    options: AppIndexOptions = {},
  ) {
    // Its form says "v", so one a newer Offlane wrote isn't read as none.
    this.file = new JsonFile<AppIndexData>(filePath, undefined, {
      marker: 'v',
    });
    this.roots = options.roots ?? defaultRoots();
    this.scan = options.scan ?? ((roots) => scanApps(roots));
    this.onChange = options.onChange;
    const data = this.file.read({ v: 1, apps: [] });
    this.apps =
      data && data.v === 1 && Array.isArray(data.apps)
        ? data.apps.filter(isAppEntry)
        : [];
  }

  /** The apps, as last scanned (or cached). */
  list(): readonly AppEntry[] {
    return this.apps;
  }

  /** Scans again and saves what it finds. While a scan runs, a call asks
   *  for one more after it, so the last change is never missed. */
  refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.scanning) {
      this.again = true;
      return this.scanning;
    }
    this.scanning = (async () => {
      do {
        this.again = false;
        try {
          const apps = await this.scan(this.roots);
          if (this.closed) return;
          if (
            this.unsaved ||
            JSON.stringify(apps) !== JSON.stringify(this.apps)
          ) {
            this.unsaved = false;
            this.apps = apps;
            this.file.write({ v: 1, apps });
            this.onChange?.(apps);
          }
        } catch (error) {
          console.warn('[launcher] App scan failed:', error);
        }
      } while (this.again && !this.closed);
    })().finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  /** Deletes the cache and makes it again. The list stays as it is until
   *  the new scan is done. */
  async rebuild(): Promise<void> {
    // First, so that a write still waiting can't bring the old one back.
    this.file.flush();
    await rm(this.filePath, { force: true });
    this.unsaved = true;
    await this.refresh();
  }

  /** Re-scans a moment after anything changes in a root folder. The
   *  read-only system folders change only with macOS, so aren't watched. */
  watch(): void {
    if (this.watchers.length > 0 || this.closed) return;
    for (const root of this.roots) {
      if (root.dir.startsWith('/System/')) continue;
      try {
        const watcher = watch(root.dir, () => this.later());
        watcher.on('error', () => watcher.close());
        this.watchers.push(watcher);
      } catch {
        // The folder doesn't exist (often ~/Applications): nothing to watch.
      }
    }
  }

  private later(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, RESCAN_DEBOUNCE_MS);
  }

  /** Stops watching and writes any unsaved scan. */
  close(): void {
    this.closed = true;
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.file.flush();
  }
}
