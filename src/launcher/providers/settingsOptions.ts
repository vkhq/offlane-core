// SPDX-License-Identifier: GPL-3.0-or-later
// The options inside System Settings' panes, read from the Mac's own files
// on a background turn after start, and kept in memory for the main search.
// Reading them takes most of a second, so it is never done on a search's
// path: a search only reads what is already in memory. What was read is
// cached in the data folder with the macOS build, the language and the
// reader's version, and read again only when one of those changes. The
// cache is taken in as soon as the provider starts, so that the options are
// found from the first search; whether it still holds for this Mac is
// checked later, on the background turn. A new cache is built while the
// old one still answers, then swapped in whole. The panes themselves are
// read in the same turn and kept in the same cache: which the Mac has, and
// what it calls them, change with macOS.
// `/System` is readable by every app, so this asks for no permission.
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  isCurrentIndex,
  MAX_OPTIONS,
  optionItem,
  type PaneBundle,
  paneOptions,
  parseIndex,
  parseLoctable,
  parseSearchTerms,
  parseStrings,
  pickLanguage,
  isLinkablePane,
  readPane,
  type PaneStrings,
  type SearchTerm,
  SETTINGS_READER_VERSION,
  type SettingOption,
  type SettingsIndexFile,
} from '../../../shared/launcher/settingsOptions';
import type { RankContext } from '../../../shared/launcher/rank';
import {
  macosOfBuild,
  settingWords,
} from '../../../shared/launcher/settingsKeywords';
import { paneItems, panesHere } from '../../../shared/launcher/settingsPanes';
import {
  findOptions,
  type OptionEntry,
  optionEntries,
} from '../../../shared/launcher/settingsSearch';
import type { LauncherItem } from '../../../shared/launcher/types';
import { writeTextAtomic } from '../../files';
import type { AppEntry } from './apps';
import { iconKey } from './icons';

/** Where macOS keeps System Settings' panes. */
export const SETTINGS_EXTENSIONS = '/System/Library/ExtensionKit/Extensions';

/** Where System Settings keeps panes of its own: on macOS 13, Siri &
 *  Spotlight's is here rather than with the others. */
export const SETTINGS_PLUGINS =
  '/System/Library/PrivateFrameworks/Settings.framework/PlugIns';

/** Where macOS says which build it is. */
const SYSTEM_VERSION = '/System/Library/CoreServices/SystemVersion.plist';

/** How long after start the options are read: after the start's own work. */
const START_DELAY_MS = 20_000;

/** The largest property list read as JSON: several times the largest table
 *  a pane has, in every language. */
const MAX_PLIST_BYTES = 64 * 1024 * 1024;

/** How long one property list may take to read. */
const READ_TIMEOUT_MS = 15_000;

export interface SettingsOptionsDeps {
  /** The cache: `userData/launcher/settings-index.json`. */
  file: string;
  /** The person's language, as "en-GB". */
  language: () => string;
  /** The folder of Settings extensions; macOS's by default. */
  root?: string;
  /** The folders of Settings extensions, read in order, where a pane found
   *  in an earlier one is passed over in a later one. macOS's two by
   *  default; `root` alone where that is given. */
  roots?: readonly string[];
  /** Reads a property list, binary or XML, into plain values. */
  readPlist?: (file: string) => Promise<unknown>;
  /** A folder's entries, by name. */
  listDir?: (dir: string) => Promise<string[]>;
  /** The macOS build ("26A434"). */
  build?: () => Promise<string>;
  /** When a file last changed, in ms. */
  mtimeOf?: (file: string) => Promise<number>;
  /** Runs the read on a background turn after start. */
  later?: (run: () => void) => void;
  log?: (line: string) => void;
}

export interface SettingsOptionsStatus {
  /** Options held, ready for the search. */
  count: number;
  /** Files that couldn't be read or understood at the last read. */
  skipped: number;
  /** Whether a read of the Mac's files is going on. */
  reading: boolean;
}

export interface SettingsOptions {
  /** Takes in the cache at once, if it is of this language, and starts
   *  the read on a background turn: the cache again, if it is current,
   *  else the Mac's files. Once only. */
  start(): void;
  /** Stops a read going on; nothing more is written. */
  stop(): void;
  /** The options held now, as launcher rows. Reads nothing from the disk:
   *  empty until the first read is done. */
  items(): readonly LauncherItem[];
  /** The panes this Mac has, as launcher rows with their icons. Reads
   *  nothing from the disk: the hand-written table's panes until the first
   *  read is done, and where no pane could be read. */
  panes(): readonly LauncherItem[];
  /** The options held now. */
  options(): readonly SettingOption[];
  /** The options that match what is typed, best first, at most `limit`,
   *  as rows with their pane's icon. Reads nothing from the disk. */
  search(text: string, context: RankContext, limit?: number): LauncherItem[];
  /** The option held with this id, if any, or the pane, as an option
   *  with no spot of its own. */
  find(itemId: string): SettingOption | undefined;
  /** The rows of those of `ids` that are options held now, in their
   *  order, with their pane's icon, for the empty launcher's Pinned
   *  section. Panes are left to `panes()`, and an id held by neither is
   *  left out: a pin waits while the options are being read, and while
   *  its option is away from this Mac. Reads nothing from the disk. */
  pinned(ids: readonly string[]): LauncherItem[];
  /** The panes' extensions, as the icon cache takes apps, so that a row's
   *  icon is drawn from its pane's. Only those in the folder read. */
  paneIcons(): readonly AppEntry[];
  status(): SettingsOptionsStatus;
  /** Whether what is held was read for this Mac as it is now (its build,
   *  the person's language, this reader), so that a pane or option not
   *  held is truly not on it. False until the background turn says so. */
  current(): boolean;
  /** The read going on, if any, for tests and for stopping. */
  idle(): Promise<void>;
}

/** Runs a program and gives what it wrote, refusing more than `limit`.
 *  It is ended when `signal` is, so that stopping leaves none running. */
function run(
  file: string,
  args: string[],
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { maxBuffer: MAX_PLIST_BYTES, timeout: READ_TIMEOUT_MS, signal },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

/** A property list as JSON, by plutil, which reads binary and XML alike.
 *  The files read here hold only text, numbers and dictionaries, which
 *  JSON can hold. */
const readPlistWithPlutil =
  (signal: AbortSignal) =>
  async (file: string): Promise<unknown> =>
    JSON.parse(
      await run(
        '/usr/bin/plutil',
        ['-convert', 'json', '-o', '-', file],
        signal,
      ),
    ) as unknown;

const listWithReaddir = (dir: string) => readdir(dir);

/** What one extension's files gave, and how many couldn't be read. */
interface PaneRead {
  options: SettingOption[];
  skipped: number;
  /** The pane, with where its extension is, when it is one. */
  panes: PaneBundle[];
}

export function createSettingsOptions(
  deps: SettingsOptionsDeps,
): SettingsOptions {
  const roots =
    deps.roots ??
    (deps.root === undefined
      ? [SETTINGS_EXTENSIONS, SETTINGS_PLUGINS]
      : [deps.root]);
  // Ends any plutil still running when the provider is stopped.
  const halt = new AbortController();
  const readPlist = deps.readPlist ?? readPlistWithPlutil(halt.signal);
  const listDir = deps.listDir ?? listWithReaddir;
  const mtimeOf =
    deps.mtimeOf ?? (async (file: string) => (await stat(file)).mtimeMs);
  const log = deps.log ?? ((line: string) => console.log(line));
  const build =
    deps.build ??
    (async () => {
      const version = (await readPlist(SYSTEM_VERSION)) as {
        ProductBuildVersion?: unknown;
      } | null;
      const found = version?.ProductBuildVersion;
      return typeof found === 'string' ? found : '';
    });
  // The default turn's timer, cleared on stop.
  let timer: NodeJS.Timeout | null = null;
  const later =
    deps.later ??
    ((task: () => void) => {
      // Never keeps a stopping core alive.
      timer = setTimeout(task, START_DELAY_MS);
      timer.unref();
    });

  let held: readonly SettingOption[] = [];
  let rows: readonly LauncherItem[] = [];
  /** Each pane row as an option with no spot of its own, for find. */
  const asOptions = (panes: readonly LauncherItem[]) =>
    new Map(
      panes.map((row): [string, SettingOption] => [
        row.id,
        {
          id: row.id,
          paneId: row.id.slice('setting:'.length),
          pane: row.title,
          title: row.title,
          strong: true,
        },
      ]),
    );
  let paneRows: readonly LauncherItem[] = paneItems([]);
  let paneById = asOptions(paneRows);
  // Whether what is held is this Mac's as it is now.
  let isCurrent = false;
  let entries: readonly OptionEntry[] = [];
  let byId = new Map<string, SettingOption>();
  let icons: readonly AppEntry[] = [];
  // A pane's icon, as the options held were drawn with.
  let iconOfPane: (paneId: string) => LauncherItem['icon'] = () => undefined;
  let skipped = 0;
  let started = false;
  let stopped = false;
  let reading: Promise<void> | null = null;
  // The cache read as the provider starts, before the background turn.
  let early: Promise<void> | null = null;
  // How many times what is held was replaced: the cache read at start is
  // taken only if nothing newer was held meanwhile.
  let holds = 0;

  /** Takes in what was read: the words each option is searched by are
   *  worked out here, once, never on a search's path, for the macOS the
   *  cache was read on. A pane's icon is drawn only from an extension
   *  directly in a folder read, whatever the cache says. */
  const hold = (index: SettingsIndexFile) => {
    icons = index.panes
      .filter(
        ({ bundle }) =>
          roots.includes(path.dirname(bundle)) && bundle.endsWith('.appex'),
      )
      .map(({ id, name, bundle, mtime }) => ({
        bundleId: id,
        path: bundle,
        name,
        altNames: [],
        mtime: Math.round(mtime),
      }));
    const keys = new Map(icons.map((pane) => [pane.bundleId, iconKey(pane)]));
    const iconOf = (paneId: string): LauncherItem['icon'] => {
      const key = keys.get(paneId);
      return key === undefined ? undefined : { type: 'cached', key };
    };
    iconOfPane = iconOf;
    const found = index.panes.map(({ id, name }) => ({ id, name }));
    const macos = macosOfBuild(index.build);
    paneRows = paneItems(found, iconOf, index.options, macos);
    // The hand-written words that go to an option on this Mac.
    const words = settingWords(
      panesHere(found),
      index.options,
      undefined,
      macos,
    );
    const options = index.options.map((option) => {
      const more = words.get(option.id);
      return more
        ? { ...option, keywords: [...(option.keywords ?? []), ...more] }
        : option;
    });
    // Each pane row's name, as an option of the same name is that row
    // again.
    const paneNames = new Map(
      paneRows.map((row) => [row.id.slice('setting:'.length), row.title]),
    );
    paneById = asOptions(paneRows);
    held = options;
    rows = options.map(optionItem);
    entries = optionEntries(options, iconOf, (paneId) => paneNames.get(paneId));
    byId = new Map(options.map((option) => [option.id, option]));
    skipped = index.skipped;
    holds += 1;
  };

  /** The cache, taken in as the provider starts if it is of the person's
   *  language, whatever build it was read on: what it holds is nearly
   *  always still right, and the background turn reads the Mac's files
   *  again if it isn't. Only the cache is read here, never `/System`. */
  async function holdCache(): Promise<void> {
    const before = holds;
    const cached = parseIndex(await readCache());
    if (stopped || holds !== before || !cached) return;
    if (cached.language !== deps.language()) return;
    hold(cached);
  }

  /** A folder's entries; none if it can't be listed (it isn't there). */
  const entriesOf = (dir: string) => listDir(dir).catch(() => [] as string[]);

  /** The search terms in one `.lproj` folder, all its files together. */
  async function termsIn(
    resources: string,
    folder: string | null,
    count: { skipped: number },
  ): Promise<SearchTerm[]> {
    if (folder === null) return [];
    const dir = path.join(resources, `${folder}.lproj`);
    const terms: SearchTerm[] = [];
    for (const name of await entriesOf(dir)) {
      if (!name.endsWith('.searchTerms')) continue;
      try {
        terms.push(...parseSearchTerms(await readPlist(path.join(dir, name))));
      } catch {
        count.skipped += 1;
      }
    }
    return terms;
  }

  /** A property list in `resources` if it is listed there; undefined if
   *  it isn't, null if it is but can't be read (and counted). */
  async function readListed(
    resources: string,
    listed: readonly string[],
    name: string,
    count: { skipped: number },
  ): Promise<unknown> {
    if (!listed.includes(name)) return undefined;
    try {
      return await readPlist(path.join(resources, name));
    } catch {
      count.skipped += 1;
      return null;
    }
  }

  /** A property list in a `.lproj` folder, if the folder has it: as
   *  readListed, and undefined where there is no such folder. */
  async function readInFolder(
    resources: string,
    folder: string | null,
    name: string,
    count: { skipped: number },
  ): Promise<unknown> {
    if (folder === null) return undefined;
    const dir = path.join(resources, `${folder}.lproj`);
    return readListed(dir, await entriesOf(dir), name, count);
  }

  /** One extension's pane and options; none if it isn't a pane that may be
   *  opened by link. The strings are read from its `.loctable` where it
   *  has one, else from the `.strings` file in each language's folder, as
   *  older versions of macOS keep them. */
  async function readExtension(
    bundle: string,
    language: string,
  ): Promise<PaneRead> {
    const count = { skipped: 0 };
    const contents = path.join(bundle, 'Contents');
    let info: unknown;
    try {
      info = await readPlist(path.join(contents, 'Info.plist'));
    } catch {
      return { options: [], skipped: 1, panes: [] };
    }
    const resources = path.join(contents, 'Resources');
    const listed = await entriesOf(resources);
    const folders = listed
      .filter((name) => name.endsWith('.lproj'))
      .map((name) => name.slice(0, -'.lproj'.length));
    const englishFolder = pickLanguage(folders, 'en');
    const localFolder = pickLanguage(folders, language);
    const otherFolder = localFolder === englishFolder ? null : localFolder;

    const names = await readListed(
      resources,
      listed,
      'InfoPlist.loctable',
      count,
    );
    // Only a Settings pane's folders are read for its older names.
    const older =
      names === undefined && isLinkablePane(info)
        ? {
            local: await readInFolder(
              resources,
              otherFolder,
              'InfoPlist.strings',
              count,
            ),
            english: await readInFolder(
              resources,
              englishFolder,
              'InfoPlist.strings',
              count,
            ),
          }
        : {};
    const pane = readPane(info, names, language, older);
    if (!pane) return { options: [], skipped: count.skipped, panes: [] };

    const english = await termsIn(resources, englishFolder, count);
    const local = await termsIn(resources, otherFolder, count);

    const loctable = await readListed(
      resources,
      listed,
      'Localizable.loctable',
      count,
    );
    let strings: { english?: PaneStrings; local?: PaneStrings };
    if (loctable === undefined) {
      const stringsIn = async (folder: string | null) => {
        const found = await readInFolder(
          resources,
          folder,
          'Localizable.strings',
          count,
        );
        return found === undefined || found === null
          ? undefined
          : parseStrings(found);
      };
      strings = {
        english: await stringsIn(englishFolder),
        local: await stringsIn(otherFolder),
      };
    } else {
      const tables = parseLoctable(loctable);
      const tableIn = (code: string | null): PaneStrings | undefined =>
        code === null ? undefined : tables.get(code);
      const englishTable = pickLanguage(tables.keys(), 'en');
      const localTable = pickLanguage(tables.keys(), language);
      strings = {
        english: tableIn(englishTable),
        local: localTable === englishTable ? undefined : tableIn(localTable),
      };
    }
    const options = paneOptions({
      pane,
      terms: { local, english },
      strings,
    });
    // Its icon is drawn as an app's is, and drawn again when it changes.
    const mtime = await mtimeOf(path.join(contents, 'Info.plist')).catch(
      () => 0,
    );
    return {
      options,
      skipped: count.skipped,
      panes: [
        {
          id: pane.id,
          name: pane.name,
          bundle,
          mtime: Math.max(0, Math.round(mtime)),
        },
      ],
    };
  }

  /** The panes' extensions in the folders, by path, each folder's by
   *  name; none where there is no such folder, as off a Mac. */
  const bundlesIn = async () => {
    const bundles: string[] = [];
    for (const root of roots) {
      const names = (await entriesOf(root))
        .filter((name) => name.endsWith('.appex'))
        .sort();
      bundles.push(...names.map((name) => path.join(root, name)));
    }
    return bundles;
  };

  /** Every pane's options, read from the Mac's files. A pane already read
   *  from an earlier extension is passed over, options and all, so that
   *  one found in two folders is listed once. */
  async function readAll(
    bundles: readonly string[],
    language: string,
  ): Promise<PaneRead | null> {
    const options: SettingOption[] = [];
    const panes: PaneBundle[] = [];
    const seen = new Set<string>();
    let unread = 0;
    for (const bundle of bundles) {
      if (stopped) return null;
      const read = await readExtension(bundle, language);
      unread += read.skipped;
      if (read.panes.some(({ id }) => seen.has(id))) continue;
      for (const { id } of read.panes) seen.add(id);
      options.push(...read.options.slice(0, MAX_OPTIONS - options.length));
      panes.push(...read.panes);
    }
    return { options, skipped: unread, panes };
  }

  /** The cache as written, or null if it is missing or unreadable. */
  async function readCache(): Promise<unknown> {
    try {
      return JSON.parse(await readFile(deps.file, 'utf8')) as unknown;
    } catch {
      return null;
    }
  }

  async function refresh() {
    // Where there are no panes to read, as off a Mac, nothing is read,
    // run, written or held.
    const bundles = await bundlesIn();
    if (bundles.length === 0 || stopped) return;
    const language = deps.language();
    const macBuild = await build().catch(() => '');
    const cached = parseIndex(await readCache());
    if (cached && isCurrentIndex(cached, macBuild, language)) {
      if (!stopped) {
        hold(cached);
        isCurrent = true;
      }
      return;
    }
    // A cache of an earlier build still answers while the new one is read:
    // what it holds is nearly always still right. One of another language
    // doesn't: its rows would be in words the person no longer reads.
    if (cached?.language === language && held.length === 0 && !stopped) {
      hold(cached);
    }
    const read = await readAll(bundles, language);
    if (!read || stopped) return;
    const index: SettingsIndexFile = {
      reader: SETTINGS_READER_VERSION,
      build: macBuild,
      language,
      skipped: read.skipped,
      options: read.options,
      panes: read.panes,
    };
    await mkdir(path.dirname(deps.file), { recursive: true });
    if (stopped) return;
    await writeTextAtomic(deps.file, JSON.stringify(index));
    if (stopped) return;
    hold(index);
    isCurrent = true;
    log(
      `Settings options read: ${read.options.length}, ${read.skipped} files skipped.`,
    );
  }

  return {
    start() {
      if (started) return;
      started = true;
      early = holdCache()
        .catch((error: unknown) => {
          log(
            `Couldn't read the Settings options' cache (${(error as NodeJS.ErrnoException).code ?? 'error'}).`,
          );
        })
        .finally(() => {
          early = null;
        });
      later(() => {
        if (stopped) return;
        reading = refresh()
          .catch((error: unknown) => {
            log(
              `Couldn't read the Settings options (${(error as NodeJS.ErrnoException).code ?? 'error'}).`,
            );
          })
          .finally(() => {
            reading = null;
          });
      });
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      halt.abort();
    },
    items: () => rows,
    panes: () => paneRows,
    options: () => held,
    search: (text, context, limit) =>
      findOptions(text, entries, context, limit),
    find: (itemId) => byId.get(itemId) ?? paneById.get(itemId),
    pinned: (ids) =>
      ids.flatMap((id) => {
        const option = byId.get(id);
        if (!option) return [];
        const icon = iconOfPane(option.paneId);
        const item = optionItem(option);
        return [icon ? { ...item, icon } : item];
      }),
    paneIcons: () => icons,
    status: () => ({ count: held.length, skipped, reading: reading !== null }),
    current: () => isCurrent,
    idle: async () => {
      await early;
      await reading;
    },
  };
}
