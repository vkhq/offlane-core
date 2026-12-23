// Everything the app keeps on this computer, measured, for Settings ›
// Storage: the files it saved for the person, its own data (toolkits,
// History, settings), its caches, and what Electron and the system keep for
// it. Anything in the data folder not claimed by a known item is listed
// under Other, so the page always accounts for the whole folder.
//
// Clearing is done by the parts that own each kind of data (the download
// manager, the session store, the toolkit installer, Electron's session),
// passed in as `actions`, so nothing is deleted behind their backs.
//
// No Electron import, so the integration tests can use it with plain Node.
import fs from 'node:fs/promises';
import path from 'node:path';

import type {
  OfflaneFolderSizes,
  StorageGroup,
  StorageItem,
  StorageItemId,
  StorageReport,
  StorageSize,
} from '../../shared/storage';
import { DATA, SUPPORT, SUPPORT_FOLDERS } from '../../shared/folder/layout';
import { SAVE_FOLDER_NAME } from '../../shared/saveFolder';
import { isAsideOf } from './kept';

/** Clears one item. It may give a note for the person, when there is more
 *  to say than that it was cleared. */
type Action = () =>
  | Promise<void | { note?: string }>
  | void
  | { note?: string };

export type InventoryDeps = {
  /** Electron's userData folder: everything the app keeps by itself. */
  userData: string;
  /** The person's home folder, shortened to ~ for display. */
  home: string;
  /** The folder downloads and tool outputs are saved in. */
  saveFolder: () => string;
  /** Files the app saved there that are still as it saved them: those that
   *  clearing the item moves to the Trash. */
  savedFiles: () => string[];
  /** Files the system keeps for the app outside userData (macOS
   *  preferences, saved window state, logs); listed only if they exist. */
  systemFiles: string[];
  /** How each item that can be cleared is cleared. */
  actions: Partial<Record<StorageItemId, Action>>;
  /** The Offlane folder in use, or null: its `support` is counted. */
  offlaneFolder?: () => string | null;
};

type Definition = {
  id: StorageItemId;
  group: StorageGroup;
  name: string;
  description: string;
  /** Paths inside userData it is made of. */
  paths: string[];
  clear?: { label: string; confirm: string | null };
  /** Listed only where it can be cleared: the launcher is macOS only. */
  onlyIfClearable?: boolean;
  /** Listed only where it is there; it is never cleared from here. */
  onlyIfPresent?: boolean;
  /** Count its files: a number worth seeing (toolkits' files aren't). */
  countFiles?: boolean;
};

/** The launcher's encrypted database (clipboard history, snippets and Pad)
 *  and its blobs and Pad's pictures, in its folder: an item of their own, which the launcher's item
 *  doesn't count again. */
const CLIPBOARD_PATHS = [
  'launcher/launcher.db',
  'launcher/launcher.db-wal',
  'launcher/launcher.db-shm',
  'launcher/launcher.db-journal',
  'launcher/blobs',
  'launcher/pad',
];

// The data folder's contents, by what they are. Names Chromium uses vary a
// little between versions; anything unlisted shows under Other.
const definitions: Definition[] = [
  {
    id: 'toolkits',
    group: 'App Data',
    name: 'Toolkits',
    description:
      'FFmpeg and the other programs tools run on. Removing them stops those tools until they are installed again.',
    paths: ['toolkits'],
    clear: {
      label: 'Remove All…',
      confirm:
        'Every installed toolkit is deleted. Tools that need one ask for it to be downloaded again.',
    },
  },
  {
    id: 'history',
    group: 'App Data',
    name: 'History',
    description:
      'Every tool session History lists, with its thumbnails and options. Your saved files are not touched.',
    paths: [
      'sessions.db',
      'sessions.db-wal',
      'sessions.db-shm',
      'sessions.db-journal',
    ],
    clear: {
      label: 'Clear…',
      confirm: 'History is emptied. This can’t be undone.',
    },
  },
  {
    id: 'download-list',
    group: 'App Data',
    name: 'Download List',
    description:
      'The downloads Download Video lists, finished or not. Clearing takes finished, failed and cancelled ones off it; the files stay.',
    paths: ['downloads/jobs.json', 'downloads/jobs.json.tmp'],
    clear: { label: 'Clear Finished', confirm: null },
  },
  {
    id: 'tool-results',
    group: 'App Data',
    name: 'Tool Results',
    description:
      'The results the tools list under their pages, finished, failed or cancelled, kept across restarts, with what Batch Rename needs to undo its renames. Clearing takes them off; the files stay as they are, and those renames can no longer be undone.',
    paths: ['tools'],
    clear: { label: 'Clear Finished', confirm: null },
  },
  {
    id: 'launcher',
    group: 'App Data',
    name: 'Launcher',
    description:
      'What the launcher has learnt from use, its calculator history, your quicklinks, aliases and hotkeys, what you pinned or hid, timers, its settings, which scripts you approved, its automatic backups, and its list of your apps with their icons. Your snippets and clipboard history are listed below.',
    paths: ['launcher.json', 'launcher.json.tmp', 'launcher'],
    onlyIfClearable: true,
    clear: {
      label: 'Reset…',
      confirm:
        'Your quicklinks, snippets, Pad pages, aliases, hotkeys and pins are deleted, and timers cancelled. The launcher forgets what you use most, its calculator history and which scripts you approved; clipboard history is deleted and turned off, script commands are turned off, and its settings, the hotkey among them, go back to how they were when the app was new. Its automatic backups are deleted and turned off; backups you exported yourself stay where you saved them. Its list of apps is made again. Your scripts themselves are left as they are.',
    },
  },
  {
    id: 'clipboard-history',
    group: 'App Data',
    name: 'Clipboard History and Snippets',
    description:
      'Your snippets and Pad pages, and what you copied if clipboard history is on: the launcher’s encrypted database, and the pictures you copied or put in Pad, each encrypted in a file of its own. Clearing deletes clipboard history only; your snippets and Pad pages stay.',
    paths: CLIPBOARD_PATHS,
    onlyIfClearable: true,
    countFiles: true,
    clear: {
      label: 'Clear Clipboard History…',
      confirm:
        'Everything clipboard history kept is deleted, pinned items too, and the space it took is given back. Your snippets stay. This can’t be undone.',
    },
  },
  {
    id: 'signatures',
    group: 'App Data',
    name: 'Saved Signatures',
    description:
      'The signatures you chose to keep for signing PDFs, each encrypted in a file of its own with a key in your Keychain.',
    paths: ['signatures'],
    clear: {
      label: 'Delete All…',
      confirm: 'Every saved signature is deleted. This can’t be undone.',
    },
  },
  {
    id: 'usage',
    group: 'App Data',
    name: 'Usage Sharing',
    description:
      'Whether you share anonymous usage data and, while you do, a random id for this install, the events waiting to be sent and a list of the last ones sent. Turning sharing off in Settings › Privacy deletes all but your answer.',
    paths: ['usage'],
    onlyIfPresent: true,
    countFiles: true,
  },
  {
    id: 'scripts',
    group: 'Your Files',
    name: 'Scripts',
    description:
      'The scripts you put in the launcher’s Scripts folder, if you use that one, for its script commands. They are yours: Offlane never deletes, changes or downloads them, and runs one only once you have approved it.',
    paths: ['Scripts'],
    onlyIfPresent: true,
    countFiles: true,
  },
  {
    id: 'unfinished-downloads',
    group: 'App Data',
    name: 'Unfinished Downloads',
    description:
      'The partly downloaded files of paused and failed downloads, kept so they can carry on where they stopped.',
    paths: ['downloads/jobs'],
    countFiles: true,
    clear: {
      label: 'Discard…',
      confirm:
        'Paused and failed downloads are cancelled and their partial files deleted. Downloads under way carry on.',
    },
  },
  {
    id: 'settings',
    group: 'App Data',
    name: 'Settings',
    description: `Your preferences: ${SAVE_FOLDER_NAME}, proxy, speed limit, sign-in browser, whether Download Video is on, which tweaks are on, and the settings each tool was last run with, such as its quality.`,
    paths: [
      'settings.json',
      'settings.json.tmp',
      'tweaks.json',
      'tweaks.json.tmp',
      'external-tools.json',
      'external-tools.json.tmp',
      'tool-settings.json',
      'tool-settings.json.tmp',
    ],
    clear: {
      label: 'Reset…',
      confirm: 'Every setting goes back to how it was when the app was new.',
    },
  },
  {
    id: 'lookups',
    group: 'Caches',
    name: 'Video Lookups',
    description:
      'What sites said about the videos you looked up, kept so a download can start without asking again.',
    paths: ['downloads/probes'],
    countFiles: true,
    clear: { label: 'Clear', confirm: null },
  },
  {
    id: 'playback',
    group: 'Caches',
    name: 'Playback Copies',
    description:
      'Copies of downloads rewrapped or converted so the in-app player can play them. Emptied each launch.',
    paths: ['playback'],
    countFiles: true,
    clear: { label: 'Clear', confirm: null },
  },
  {
    id: 'web-cache',
    group: 'Caches',
    name: 'Window Cache',
    description:
      'Compiled scripts, graphics shaders and other files the app’s window keeps to start faster. Some stays in use until the app is relaunched.',
    paths: [
      'Cache',
      'Code Cache',
      'GPUCache',
      'GPUPersistentCache',
      'DawnCache',
      'DawnGraphiteCache',
      'DawnWebGPUCache',
      'GraphiteDawnCache',
      'Shared Dictionary',
      'blob_storage',
      'VideoDecodeStats',
      'Service Worker',
    ],
    clear: { label: 'Clear', confirm: null },
  },
  {
    id: 'page-data',
    group: 'Caches',
    name: 'Window Storage',
    description:
      'Small things the window remembers: recently used tools, Home’s layout and your open tabs.',
    paths: [
      'Local Storage',
      'Session Storage',
      'WebStorage',
      'IndexedDB',
      'databases',
    ],
    clear: {
      label: 'Clear…',
      confirm:
        'Recently used tools and Home’s layout are forgotten, and the window reloads.',
    },
  },
  {
    id: 'electron',
    group: 'Electron and System',
    name: 'Electron Internals',
    description:
      'Files the app’s Electron runtime keeps for itself: cookies, network state, its own preferences and lock files. Made again at every launch.',
    paths: [
      'Cookies',
      'Cookies-journal',
      'DIPS',
      'DIPS-wal',
      'DIPS-shm',
      'Trust Tokens',
      'Trust Tokens-journal',
      'Network Persistent State',
      'TransportSecurity',
      'Network',
      'Preferences',
      'Local State',
      'declarative_performance_observer.db',
      'declarative_performance_observer.db-journal',
      'shared_proto_db',
      'SingletonCookie',
      'SingletonLock',
      'SingletonSocket',
      'DevToolsActivePort',
      'Crashpad',
      'Partitions',
    ],
    clear: { label: 'Clear Cookies', confirm: null },
  },
];

/** Every path inside userData that an item is made of, so a test can check
 *  that each is also given a place in the Offlane folder's register. */
export const inventoryPaths = (): string[] =>
  definitions.flatMap((item) => item.paths);

/** Bytes and file count under `target`; links count as themselves. */
async function measure(
  target: string,
): Promise<{ size: number; files: number }> {
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch {
    return { size: 0, files: 0 };
  }
  if (!stat.isDirectory()) return { size: stat.size, files: 1 };
  let size = 0;
  let files = 0;
  const entries = await fs
    .readdir(target, { recursive: true, withFileTypes: true })
    .catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    try {
      size += (await fs.lstat(path.join(entry.parentPath, entry.name))).size;
      files += 1;
    } catch {
      // Gone while counting.
    }
  }
  return { size, files };
}

/**
 * What each part of the Offlane folder at `root` takes, by the bytes its
 * files hold: `data`, `support`, and what `support` holds by the folders in it
 * this Offlane knows, the rest under `other`. Each part is walked on its
 * own, so one that can't be read leaves the other counted. Anything else at
 * the folder's top is no part of it, and not counted.
 */
export async function measureOfflaneFolder(
  root: string,
): Promise<OfflaneFolderSizes> {
  const known = new Set(SUPPORT_FOLDERS);
  const inSupport: Record<string, StorageSize> = {};
  const data = await walkPart(path.join(root, DATA), () => {});
  const support = await walkPart(path.join(root, SUPPORT), (names, size) => {
    // Only what is inside one of the folders: a file or a link at the top
    // with a folder's name is no folder of things.
    const part = names.length >= 2 && known.has(names[0]) ? names[0] : 'other';
    inSupport[part] ??= { size: 0, files: 0 };
    inSupport[part].size += size;
    inSupport[part].files += 1;
  });
  return { data, support, inSupport };
}

/**
 * Bytes and files under one part, each file also given to `each` by its
 * names within the part. Sizes are what `lstat` says a file holds, never
 * the blocks it takes, so they read the same on any disk. Each entry is
 * looked at with `lstat` and only a real folder is gone into: a link, to a
 * folder or not, is counted as itself and never followed, whatever the
 * disk says of its type, which a recursive listing would trust.
 */
async function walkPart(
  dir: string,
  each: (names: string[], size: number) => void,
): Promise<StorageSize> {
  const found: StorageSize = { size: 0, files: 0 };
  const count = (names: string[], size: number) => {
    found.size += size;
    found.files += 1;
    each(names, size);
  };
  let stat;
  try {
    stat = await fs.lstat(dir);
  } catch {
    return found;
  }
  if (!stat.isDirectory()) {
    count([], stat.size);
    return found;
  }
  const folders: string[][] = [[]];
  for (let names = folders.pop(); names; names = folders.pop()) {
    const children = await fs
      .readdir(path.join(dir, ...names))
      .catch(() => [] as string[]);
    for (const child of children) {
      const within = [...names, child];
      let info;
      try {
        info = await fs.lstat(path.join(dir, ...within));
      } catch {
        // Gone while counting.
        continue;
      }
      if (info.isDirectory()) folders.push(within);
      else count(within, info.size);
    }
  }
  return found;
}

async function measureAll(targets: string[]) {
  let size = 0;
  let files = 0;
  for (const target of targets) {
    const found = await measure(target);
    size += found.size;
    files += found.files;
  }
  return { size, files };
}

async function exists(target: string) {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** A child-of-userData path's top-level name: "downloads/jobs" → downloads. */
const top = (relative: string) => relative.split('/')[0];

export class StorageInventory {
  constructor(private readonly deps: InventoryDeps) {}

  /** `~/…` instead of the full home folder, for display. */
  private display(target: string) {
    return target.startsWith(this.deps.home + path.sep)
      ? `~${target.slice(this.deps.home.length)}`
      : target;
  }

  private abs(relative: string) {
    return path.join(this.deps.userData, ...relative.split('/'));
  }

  /** Entries in userData that no item claims, as paths inside it. */
  private async unclaimed(): Promise<string[]> {
    const claimed = new Set(definitions.flatMap((item) => item.paths));
    const tops = new Set([...claimed].map(top));
    const found: string[] = [];
    for (const name of await fs.readdir(this.deps.userData).catch(() => [])) {
      if (!tops.has(name)) {
        found.push(name);
        continue;
      }
      // Claimed whole (launcher/), even if part of it is another item's.
      if (claimed.has(name)) continue;
      // A claimed folder some of whose contents are claimed separately
      // (downloads/): anything else in it is unclaimed.
      const children = [...claimed].filter((item) =>
        item.startsWith(`${name}/`),
      );
      if (children.length === 0) continue;
      for (const child of await fs.readdir(this.abs(name)).catch(() => [])) {
        if (!claimed.has(`${name}/${child}`)) found.push(`${name}/${child}`);
      }
    }
    return found;
  }

  async report(): Promise<StorageReport> {
    const items: StorageItem[] = [];
    const clearable = (id: StorageItemId) => id in this.deps.actions;

    // The files saved for the person: theirs, so moved to the Trash, never
    // deleted outright.
    const saved = this.deps.savedFiles();
    const savedSize = await measureAll(saved);
    items.push({
      id: 'saved-files',
      group: 'Your Files',
      name: 'Saved Files',
      description:
        'Videos and files the app saved for you that it still lists: finished downloads, and what tools made since the app opened. Moving them to the Trash takes them off the download list too.',
      location: this.display(this.deps.saveFolder()),
      size: savedSize.size,
      files: savedSize.files,
      revealable: true,
      clear:
        clearable('saved-files') && savedSize.files > 0
          ? {
              label: 'Move to Trash…',
              confirm: `${savedSize.files} file${savedSize.files === 1 ? '' : 's'} the app saved go to the Trash, where you can still get them back.`,
            }
          : null,
    });

    for (const definition of definitions) {
      if (definition.onlyIfClearable && !clearable(definition.id)) continue;
      if (
        definition.onlyIfPresent &&
        !(await exists(this.abs(definition.paths[0])))
      ) {
        continue;
      }
      const measured = await measureAll(
        definition.paths.map((p) => this.abs(p)),
      );
      // What another item lists inside one of its folders is that item's.
      const inside = definitions
        .flatMap((other) => (other === definition ? [] : other.paths))
        .filter((other) =>
          definition.paths.some((own) => other.startsWith(`${own}/`)),
        );
      const theirs = await measureAll(inside.map((p) => this.abs(p)));
      measured.size -= theirs.size;
      measured.files -= theirs.files;
      items.push({
        id: definition.id,
        group: definition.group,
        name: definition.name,
        description: definition.description,
        location: this.display(await this.locate(definition)),
        size: measured.size,
        files: definition.countFiles ? measured.files : null,
        revealable: true,
        clear:
          definition.clear && clearable(definition.id)
            ? definition.clear
            : null,
      });
    }

    // The Offlane folder's own part: what is saved there for another Mac.
    // Results in its `data` are the person's files, so not counted again.
    // Never cleared from here: Erase All and each Reset ask about it.
    const offlane = this.deps.offlaneFolder?.() ?? null;
    if (offlane) {
      const parts = await measureOfflaneFolder(offlane);
      const support = parts.support;
      items.push({
        id: 'offlane-folder',
        group: 'Your Files',
        name: 'Offlane Folder',
        description:
          'What Offlane saves to your Offlane folder so you can move to another Mac: settings, aliases, scripts, and what you make, the private part locked with your password. Results in its data folder are counted as files you saved.',
        location: this.display(offlane),
        size: support.size,
        files: support.files,
        revealable: true,
        clear: null,
        parts,
      });
    }

    const other = await this.unclaimed();
    const otherSize = await measureAll(other.map((p) => this.abs(p)));
    if (other.length > 0) {
      items.push({
        id: 'other',
        group: 'Electron and System',
        name: 'Other',
        description: `In the data folder but not recognised: ${other.join(', ')}.`,
        location: this.display(this.deps.userData),
        size: otherSize.size,
        files: otherSize.files,
        revealable: true,
        clear: null,
      });
    }

    const system: string[] = [];
    for (const file of this.deps.systemFiles) {
      if (await exists(file)) system.push(file);
    }
    if (system.length > 0) {
      const systemSize = await measureAll(system);
      items.push({
        id: 'system',
        group: 'Electron and System',
        name: 'Kept by the System',
        description: `Outside the app’s folder, kept for it by the system: ${system
          .map((file) => this.display(file))
          .join(', ')}. The system recreates them while the app runs.`,
        location: this.display(path.dirname(system[0])),
        size: systemSize.size,
        files: systemSize.files,
        revealable: true,
        clear: null,
      });
    }

    return {
      dataFolder: this.display(this.deps.userData),
      total: items.reduce((sum, item) => sum + item.size, 0),
      items,
    };
  }

  /** An item's first file that exists, else its first: where it is. */
  private async locate(definition: Definition) {
    for (const relative of definition.paths) {
      if (await exists(this.abs(relative))) return this.abs(relative);
    }
    return this.abs(definition.paths[0]);
  }

  /** The path Show in Finder opens for an item; null if there is none. */
  async revealPath(id: StorageItemId): Promise<string | null> {
    if (id === 'saved-files') return this.deps.saveFolder();
    if (id === 'other') return this.deps.userData;
    if (id === 'offlane-folder') return this.deps.offlaneFolder?.() ?? null;
    if (id === 'system') {
      for (const file of this.deps.systemFiles) {
        if (await exists(file)) return file;
      }
      return null;
    }
    const definition = definitions.find((item) => item.id === id);
    for (const relative of definition?.paths ?? []) {
      if (await exists(this.abs(relative))) return this.abs(relative);
    }
    return this.deps.userData;
  }

  /** Whether `id` can be cleared from here at all. */
  clearable(id: StorageItemId): boolean {
    return id in this.deps.actions;
  }

  /** Clears an item, and gives the note its action gave, if any. */
  async clear(id: StorageItemId): Promise<string | undefined> {
    const action = this.deps.actions[id];
    if (!action) throw new Error('This can’t be cleared from here.');
    const done = await action();
    await this.clearAside(id);
    const note = done ? done.note : undefined;
    return typeof note === 'string' ? note : undefined;
  }

  /** Deletes the copies of an item's files that were set aside as they
   *  couldn't be read: cleared, nothing of it is left behind. */
  private async clearAside(id: StorageItemId): Promise<void> {
    const definition = definitions.find((item) => item.id === id);
    for (const relative of definition?.paths ?? []) {
      const file = this.abs(relative);
      const folder = path.dirname(file);
      for (const name of await fs.readdir(folder).catch(() => [])) {
        if (isAsideOf(name, path.basename(file))) {
          await fs.rm(path.join(folder, name), { force: true });
        }
      }
    }
  }

  /** Clears every item that can be, except the person's own files and
   *  those in `except`. Each is tried even if an earlier one fails; the
   *  first failure is thrown. */
  async eraseAll(except: readonly StorageItemId[] = []): Promise<void> {
    let failure: unknown = null;
    for (const id of Object.keys(this.deps.actions) as StorageItemId[]) {
      if (id === 'saved-files' || except.includes(id)) continue;
      try {
        await this.clear(id);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }
}
