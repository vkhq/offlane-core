// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's own things as they join the Offlane folder: quicklinks,
// colour schemes, window layouts and their commands, work session lists,
// and the choices that are one thing each (Translate's pairs, Character
// Finder's characters, Speak to Type's words, the colour scheme in use).
// Each kind joins through FolderInStep (./inStep.ts), which joins it to the
// folder's one owner; nothing here writes to the folder.
//
// The working copy is the launcher's store. This part follows it: after
// each change the store makes, it compares each kind with what it saw last,
// and tells the folder which items changed and which the person deleted.
// The whole store put in place at once (Reset, or a backup brought back)
// deletes nothing in the folder: only a deletion the person made does.
//
// Each item's file says when it last changed. The store doesn't keep that,
// so it is kept here, in a small note on this Mac beside the folder's
// other notes, and a file is never written again only because a time was
// forgotten. Without the note, each item is given the time it is first
// seen, and its file is written once more.
//
// No Electron import: everything is passed in, so tests run under Node.
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Fields } from '../../shared/folder/envelope';
import { isItemId, type Kind } from '../../shared/folder/kinds';
import {
  type Choice,
  choiceFile,
  choiceFiles,
  choiceOf,
  CHOICES,
  inFolder,
  isChoice,
  type LauncherPlace,
  quicklinkFile,
  quicklinkOf,
  runsByName,
  schemeFile,
  schemeOf,
  targetPath,
  type WindowSet,
  windowSetFile,
  windowSetOf,
  workListFile,
  workListOf,
} from '../../shared/folder/launcherItems';
import type { PlaceRoots } from '../../shared/folder/places';
import {
  CHARACTER_BASE,
  type CharacterSet,
  characterSet,
} from '../../shared/launcher/characters/set';
import {
  type Quicklink,
  readQuicklink,
} from '../../shared/launcher/quicklinks';
import type { Scheme } from '../../shared/launcher/scheme';
import { DEFAULT_SCHEME_ID } from '../../shared/launcher/schemeBuiltIns';
import type { SchemeState } from '../../shared/launcher/schemeList';
import type { WorkList } from '../../shared/launcher/workSessions';
import type { WindowSets } from '../../shared/windows/saved';
import type { KeptPart, LauncherShown, LauncherStore } from '../launcher/store';
import type { ListedKind, SearchList } from './inStep';
import { readNote, writeNote } from './noteFile';
import { filePath, type WorkingItem } from './saver';

/** The kinds this part brings, in the order they join: the colour schemes
 *  before the choice of which is in use. */
export const LAUNCHER_KINDS = [
  'quicklink',
  'scheme',
  'layout',
  'session',
  'choice',
] as const satisfies readonly Kind[];
export type LauncherKind = (typeof LAUNCHER_KINDS)[number];

/** What of the store this part reads and changes. */
export type LauncherKindsStore = Pick<
  LauncherStore,
  | 'onKept'
  | 'quicklinks'
  | 'saveQuicklink'
  | 'removeQuicklink'
  | 'quicklinkHold'
  | 'holdQuicklink'
  | 'approveQuicklink'
  | 'schemes'
  | 'saveSchemes'
  | 'windowSets'
  | 'saveWindowSets'
  | 'workSessions'
  | 'saveWorkSessions'
  | 'translate'
  | 'saveTranslate'
  | 'characters'
  | 'saveCharacters'
  | 'getSettings'
  | 'setSettings'
>;

/** Where the folder's in-step part is told of changes. */
export interface LauncherKindsFolder {
  join(part: ListedKind): void;
  changed(kind: Kind, id: string): Promise<void>;
  deleted(kind: Kind, id: string): Promise<void>;
}

export interface LauncherKindsDeps {
  store: LauncherKindsStore;
  /** The apps here, to find a quicklink's app by its bundle id. */
  apps: () => readonly { bundleId: string; path: string }[];
  /** The home folder, and the Offlane folder in use. */
  roots: () => PlaceRoots;
  /** The core's notes folder on this Mac, as the folder's owner's. */
  notes: string;
  now?: () => number;
  /** A kind's list was made again: whoever draws its things draws them
   *  again, as some may have been taken in. */
  shown?: (kind: LauncherKind) => void;
  log?: (line: string) => void;
  /** How the disk is looked at; the disk itself by default. */
  disk?: DiskLook;
}

/** What a file or folder is, as the disk says: which disk, and which
 *  thing on it, whatever path leads there. */
export interface DiskEntry {
  dev: bigint;
  ino: bigint;
  isFile(): boolean;
  isDirectory(): boolean;
}

/** Looking at the disk: following every link, as opening does. */
export interface DiskLook {
  realpath(at: string): Promise<string>;
  stat(at: string): Promise<DiskEntry>;
}

const DISK: DiskLook = {
  realpath: (at) => realpath(at),
  stat: (at) => stat(at, { bigint: true }),
};

/** The note of when each item last changed, in the notes folder. */
export const TIMES_FILE = 'launcher-times.json';
/** Far more than the store keeps of all these kinds together. */
const MAX_TIMES = 5_000;
const MAX_TIMES_BYTES = 1024 * 1024;

/** A work list's id, from its name: lists are known by their names, in any
 *  case, so one name is always one file. */
export const workListId = (name: string): string =>
  createHash('sha256')
    .update(name.toLowerCase(), 'utf8')
    .digest('hex')
    .slice(0, 32);

const keyOf = (kind: Kind, id: string) => `${kind}\u0000${id}`;

/** What each part of the store holds of these kinds. */
const KINDS_OF: Record<KeptPart, readonly LauncherKind[]> = {
  quicklinks: ['quicklink'],
  schemes: ['scheme', 'choice'],
  windowSets: ['layout'],
  workSessions: ['session'],
  translate: ['choice'],
  characters: ['choice'],
  settings: ['choice'],
  all: LAUNCHER_KINDS,
};

/** An item as the store has it, as text, to tell when it changed. */
type Seen = Map<string, string>;

/** What would run of a quicklink, as its SHA-256: what it opens, and in. */
const runHash = (link: Quicklink): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        link.template,
        link.openWith ?? null,
        link.openWithBundleId ?? null,
      ]),
      'utf8',
    )
    .digest('hex');

/** `at` and every folder above it, deepest first. */
function andAbove(at: string): string[] {
  const all = [at];
  for (let up = path.dirname(at); up !== all.at(-1); up = path.dirname(up)) {
    all.push(up);
  }
  return all;
}

/** The real path of `at`: its deepest part that is there with every link
 *  followed, and the rest as it is. */
async function realPathOf(disk: DiskLook, at: string): Promise<string> {
  const rest: string[] = [];
  let here = at;
  for (;;) {
    try {
      return path.join(await disk.realpath(here), ...rest.reverse());
    } catch {
      const up = path.dirname(here);
      if (up === here) return at;
      rest.push(path.basename(here));
      here = up;
    }
  }
}

export class LauncherKinds {
  readonly #deps: LauncherKindsDeps;
  readonly #disk: DiskLook;
  readonly #now: () => number;
  /** What each kind held when last looked at, by id. */
  readonly #seen = new Map<LauncherKind, Seen>();
  /** When each item last changed, by kind and id. */
  readonly #times = new Map<string, number>();
  #timesRead: Promise<void> | null = null;
  #timesQueue: Promise<void> = Promise.resolve();
  #timesDirty = false;
  /** Set while the folder's part changes an item in the store, taking it
   *  in or finishing its deletion: that change is the folder's own, so it
   *  isn't told back, and an item taken in has its file's time. */
  #quiet: { kind: LauncherKind; id: string; changed?: number } | null = null;
  /** Ids the folder can't name, each logged once. */
  readonly #unnamed = new Set<string>();
  #folder: LauncherKindsFolder | null = null;
  /** What the folder was told and hasn't settled yet. */
  readonly #telling = new Set<Promise<void>>();
  #unwatch: (() => void) | null = null;
  #characters: CharacterSet | null = null;
  /**
   * What the launcher shows in place of each item taken in and not yet in
   * its kind's list: the item as it was, or null for one that is new. The
   * lists are swapped once a whole folder is in, and until then nothing
   * taken in is shown.
   */
  readonly #heldBack = new Map<LauncherKind, Map<string, unknown>>();

  constructor(deps: LauncherKindsDeps) {
    this.#deps = deps;
    this.#disk = deps.disk ?? DISK;
    this.#now = deps.now ?? Date.now;
  }

  /** Joins every kind to the folder, and follows the store from now. */
  join(folder: LauncherKindsFolder): void {
    if (this.#folder) throw new Error('These kinds have joined.');
    this.#folder = folder;
    for (const kind of LAUNCHER_KINDS) {
      this.#seen.set(kind, this.#look(kind));
      folder.join(this.#listed(kind));
    }
    this.#unwatch = this.#deps.store.onKept((part, how) =>
      this.#kept(part, how),
    );
  }

  /** Stops following the store. */
  stop(): void {
    this.#unwatch?.();
    this.#unwatch = null;
  }

  /** Settles once the folder has been told of every change so far, and
   *  the note of times is written as it is now. */
  async idle(): Promise<void> {
    await Promise.all(this.#telling);
    await this.#timesRead;
    await this.#timesQueue;
  }

  /** Tells the folder something; never rejects. */
  #tell(work: Promise<void>, failed: string): void {
    const told = work.catch(() => this.#log(failed));
    this.#telling.add(told);
    told.finally(() => this.#telling.delete(told)).catch(() => {});
  }

  // ---- The store's items

  /** Each item of `kind` the store has now, by id: as the store holds it,
   *  for telling changes, and as its file holds it. */
  #items(
    kind: LauncherKind,
  ): Map<string, { text: string; file: () => Fields }> {
    const { store } = this.#deps;
    const items = new Map<string, { text: string; file: () => Fields }>();
    const add = (id: string, value: unknown, file: () => Fields) => {
      // One the folder can't name is never saved there, and logged.
      if (!filePath(kind, id)) {
        if (!this.#unnamed.has(keyOf(kind, id))) {
          this.#unnamed.add(keyOf(kind, id));
          this.#log(`A ${kind} has an id the Offlane folder can’t name.`);
        }
        return;
      }
      items.set(id, { text: JSON.stringify(value), file });
    };
    switch (kind) {
      case 'quicklink':
        for (const link of store.quicklinks()) {
          add(link.id, link, () => quicklinkFile(link, this.#place()));
        }
        break;
      case 'scheme':
        for (const scheme of store.schemes().custom) {
          add(scheme.id, scheme, () => schemeFile(scheme));
        }
        break;
      case 'layout': {
        const sets = store.windowSets();
        for (const layout of sets.layouts) {
          const set: WindowSet = { of: 'layout', layout };
          add(layout.id, set, () => windowSetFile(set));
        }
        for (const command of sets.commands) {
          const set: WindowSet = { of: 'command', command };
          add(command.id, set, () => windowSetFile(set));
        }
        break;
      }
      case 'session':
        for (const list of store.workSessions().lists) {
          add(workListId(list.name), list, () => workListFile(list));
        }
        break;
      case 'choice': {
        const { chosen, appearance } = store.schemes();
        const files = choiceFiles({
          translate: store.translate(),
          characters: store.characters(),
          words: store.getSettings().speakToTypeVocabulary,
          schemes: { chosen, appearance },
        });
        for (const [id, file] of files) add(id, file, () => file);
        break;
      }
    }
    return items;
  }

  #look(kind: LauncherKind): Seen {
    return new Map(
      [...this.#items(kind)].map(([id, item]) => [id, item.text] as const),
    );
  }

  /** The store changed a part: each kind it holds is compared with what
   *  was seen, and the folder is told what changed. */
  #kept(part: KeptPart, how: 'edit' | 'replace'): void {
    const folder = this.#folder;
    if (!folder) return;
    const now = this.#now();
    const quiet = this.#quiet;
    for (const kind of KINDS_OF[part] ?? []) {
      const before = this.#seen.get(kind) ?? new Map<string, string>();
      const after = this.#look(kind);
      this.#seen.set(kind, after);
      const own = (id: string) => quiet?.kind === kind && quiet.id === id;
      // The whole store put in place shows as it is: nothing is held back.
      if (how === 'replace') this.#heldBack.delete(kind);
      for (const [id, text] of after) {
        if (before.get(id) === text) continue;
        if (own(id)) {
          if (quiet?.changed !== undefined) {
            this.#setTime(kind, id, quiet.changed);
          }
          continue;
        }
        // What the person changed here shows at once.
        this.#heldBack.get(kind)?.delete(id);
        this.#setTime(kind, id, now);
        this.#tell(
          folder.changed(kind, id),
          `A ${kind} couldn’t be marked to save.`,
        );
      }
      for (const id of before.keys()) {
        if (after.has(id)) continue;
        if (!own(id)) this.#heldBack.get(kind)?.delete(id);
        this.#dropTime(kind, id);
        // Only a deletion the person made deletes the folder's file.
        if (how !== 'edit' || own(id)) continue;
        this.#tell(
          folder.deleted(kind, id),
          `A deleted ${kind} is saved to the Offlane folder later.`,
        );
      }
    }
  }

  // ---- Joining

  #listed(kind: LauncherKind): ListedKind {
    return {
      kind,
      search: new KindList(
        () => new Set(this.#items(kind).keys()),
        (ids) => {
          // In the list now, so shown as the store has it.
          const held = this.#heldBack.get(kind);
          if (!held) return;
          if (ids === null) held.clear();
          else for (const id of ids) held.delete(id);
        },
        () => this.#deps.shown?.(kind),
      ),
      list: async () => [...this.#items(kind).keys()],
      read: async (id) => this.#read(kind, id),
      check: (id, value) => this.#check(kind, id, value),
      takeIn: async (id, value, changed) =>
        this.#takeIn(kind, id, value, changed),
      remove: async (id) => this.#remove(kind, id),
    };
  }

  async #read(kind: LauncherKind, id: string): Promise<WorkingItem | null> {
    await this.#readTimes();
    const item = this.#items(kind).get(id);
    if (!item) return null;
    let changed = this.#times.get(keyOf(kind, id));
    if (changed === undefined) {
      changed = this.#now();
      this.#setTime(kind, id, changed);
    }
    return { value: item.file(), changed };
  }

  /** What this Offlane makes of a file: as it would write it, from what it
   *  read; null for one it can't use. */
  #check(
    kind: LauncherKind,
    id: string,
    value: Readonly<Fields>,
  ): Fields | null {
    switch (kind) {
      case 'quicklink': {
        const link = quicklinkOf(id, value, this.#place());
        return link ? quicklinkFile(link, this.#place()) : null;
      }
      case 'scheme': {
        const scheme = schemeOf(id, value);
        return scheme ? schemeFile(scheme) : null;
      }
      case 'layout': {
        const set = windowSetOf(id, value);
        return set ? windowSetFile(set) : null;
      }
      case 'session': {
        const list = workListOf(id, value, workListId);
        return list ? workListFile(list) : null;
      }
      case 'choice': {
        if (!isChoice(id)) return null;
        const read = choiceOf(id, value, () => this.#characterSet());
        return read ? choiceFile(read) : null;
      }
    }
  }

  /** Puts an item read from the folder in the store, as `check` gave it.
   *  Throws when the store wouldn't keep it, such as one past the most
   *  there may be, so it is left in the folder and counted. */
  async #takeIn(
    kind: LauncherKind,
    id: string,
    value: Fields,
    changed: number,
  ): Promise<void> {
    await this.#readTimes();
    const { store } = this.#deps;
    // A quicklink is looked at on the disk first, before anything changes.
    let link: Quicklink | null = null;
    let runs = false;
    if (kind === 'quicklink') {
      const read = quicklinkOf(id, value, this.#place());
      if (read && (await this.#landsInFolder(read))) {
        throw new Error('A quicklink couldn’t be kept.');
      }
      runs = read !== null && (await this.#wouldRun(read, value));
      link = read;
    }
    const fresh = this.#holdBack(kind, id);
    this.#quiet = { kind, id, changed };
    try {
      switch (kind) {
        case 'quicklink': {
          const others = store.quicklinks().filter((one) => one.id !== id);
          // Checked again against the links here: an alias another has is
          // dropped, as the launcher does with its own file.
          const kept = link && readQuicklink(link, others);
          if (!kept) throw new Error('A quicklink couldn’t be kept.');
          this.#holdIfRuns(kept, runs);
          store.saveQuicklink(kept);
          break;
        }
        case 'scheme': {
          const scheme = schemeOf(id, value);
          if (!scheme) throw new Error('A scheme couldn’t be kept.');
          const state = store.schemes();
          const custom = state.custom.filter((one) => one.id !== id);
          store.saveSchemes({ ...state, custom: [...custom, scheme] });
          break;
        }
        case 'layout': {
          const set = windowSetOf(id, value);
          if (!set) throw new Error('A layout couldn’t be kept.');
          const sets = store.windowSets();
          const layouts = sets.layouts.filter((one) => one.id !== id);
          const commands = sets.commands.filter((one) => one.id !== id);
          store.saveWindowSets(
            set.of === 'layout'
              ? { layouts: [...layouts, set.layout], commands }
              : { layouts, commands: [...commands, set.command] },
          );
          break;
        }
        case 'session': {
          const list = workListOf(id, value, workListId);
          if (!list) throw new Error('A list couldn’t be kept.');
          const kept = store.workSessions();
          const lists = kept.lists.filter((one) => workListId(one.name) !== id);
          store.saveWorkSessions({ ...kept, lists: [...lists, list] });
          break;
        }
        case 'choice': {
          const read = isChoice(id)
            ? choiceOf(id, value, () => this.#characterSet())
            : null;
          if (!read) throw new Error('A choice couldn’t be kept.');
          this.#putChoice(read);
          break;
        }
      }
    } catch (error) {
      // Nothing changed: nothing is held back for it.
      if (fresh) this.#heldBack.get(kind)?.delete(id);
      throw error;
    } finally {
      this.#quiet = null;
    }
    // The store checks again as it keeps, and may leave it out, such as
    // one past the most there may be: then it isn't taken in.
    if (!this.#items(kind).has(id)) {
      if (fresh) this.#heldBack.get(kind)?.delete(id);
      if (kind === 'quicklink') store.approveQuicklink(id);
      throw new Error('That couldn’t be kept.');
    }
  }

  // ---- Quicklinks that would run something

  /** Whether a link's target, or its app, is inside the Offlane folder
   *  once every link on the way is followed. */
  async #landsInFolder(link: Quicklink): Promise<boolean> {
    const { folder } = this.#deps.roots();
    if (folder === null) return false;
    const disk = this.#disk;
    const realFolder = await realPathOf(disk, folder);
    // The folder as the disk knows it: a path that reaches it by any other
    // name (a firmlink, `/.vol`, a link, another case) is the same thing.
    const folderIs = await disk.stat(folder).catch(() => null);
    const paths: { path: string; partial: boolean }[] = [];
    const where = targetPath(link.template, this.#deps.roots());
    if (where === 'unreadable') return true;
    if (where !== 'none') paths.push(where);
    if (link.openWith) paths.push({ path: link.openWith, partial: false });
    for (const { path: at, partial } of paths) {
      if (inFolder(at, folder, partial)) return true;
      // A part cut short isn't a name on the disk: its folder is followed.
      const whole = partial ? path.dirname(at) : at;
      const realWhole = await realPathOf(disk, whole);
      const real = partial
        ? path.join(realWhole, path.basename(at))
        : realWhole;
      if (
        inFolder(real, realFolder, partial) ||
        inFolder(real, folder, partial)
      ) {
        return true;
      }
      if (!folderIs) continue;
      // The deepest part that is there, and each folder above it, by the
      // path given and by the path the disk gives back.
      for (const each of new Set([
        ...andAbove(whole),
        ...andAbove(realWhole),
      ])) {
        const found = await disk.stat(each).catch(() => null);
        if (found && found.dev === folderIs.dev && found.ino === folderIs.ino) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Whether a link from the folder waits for approval here before it opens:
   * every one whose target is a file, or may be one (filled in as it
   * opens, or not there yet), or is an app, and every one that opens in an
   * app not found by its bundle id. A folder, a site, or a link that opens
   * in an app found here by its bundle id outside the folder, isn't held.
   */
  async #wouldRun(link: Quicklink, value: Readonly<Fields>): Promise<boolean> {
    if (link.openWith) {
      const bundle = value.openWithApp;
      const found =
        typeof bundle === 'string' ? this.#place().appPath(bundle) : null;
      if (found !== link.openWith) return true;
    }
    const where = targetPath(link.template, this.#deps.roots());
    if (where === 'none') return false;
    if (where === 'unreadable' || where.filled) return true;
    if (runsByName(where.path)) return true;
    const disk = this.#disk;
    try {
      const found = await disk.stat(where.path);
      if (!found.isDirectory()) return true;
      // A folder that is an app runs as it opens.
      return runsByName(await disk.realpath(where.path));
    } catch {
      // Nothing there now: what comes there later is opened as it is,
      // so it is held all the same.
      return true;
    }
  }

  /**
   * Holds a link taken in that would run something until it is approved
   * on this Mac, written before the link itself. What is already here as
   * it is, made or approved here, stays as it is; one that no longer runs
   * anything is let go.
   */
  #holdIfRuns(link: Quicklink, runs: boolean): void {
    const { store } = this.#deps;
    const held = store.quicklinkHold(link.id) !== undefined;
    if (!runs) {
      if (held) store.approveQuicklink(link.id);
      return;
    }
    const hash = runHash(link);
    const here = store.quicklinks().find((one) => one.id === link.id);
    if (held || !here || runHash(here) !== hash) {
      store.holdQuicklink(link.id, hash);
    }
  }

  // ---- What the launcher shows

  /** Notes what the launcher shows of an item about to be taken in, until
   *  its kind's list is swapped: it as it is now, or null for none. */
  #holdBack(kind: LauncherKind, id: string): boolean {
    let held = this.#heldBack.get(kind);
    if (!held) this.#heldBack.set(kind, (held = new Map()));
    if (held.has(id)) return false;
    held.set(id, this.#current(kind, id));
    return true;
  }

  #current(kind: LauncherKind, id: string): unknown {
    const { store } = this.#deps;
    switch (kind) {
      case 'quicklink':
        return store.quicklinks().find((one) => one.id === id) ?? null;
      case 'scheme':
        return store.schemes().custom.find((one) => one.id === id) ?? null;
      case 'layout': {
        const sets = store.windowSets();
        const layout = sets.layouts.find((one) => one.id === id);
        if (layout) return { of: 'layout', layout } satisfies WindowSet;
        const command = sets.commands.find((one) => one.id === id);
        return command
          ? ({ of: 'command', command } satisfies WindowSet)
          : null;
      }
      case 'session':
        return (
          store
            .workSessions()
            .lists.find((one) => workListId(one.name) === id) ?? null
        );
      case 'choice': {
        const { chosen, appearance } = store.schemes();
        return id === 'scheme-in-use' ? { chosen, appearance } : null;
      }
    }
  }

  /** `items` as shown: each held back as it was, or left out. */
  #shownOf<T>(
    kind: LauncherKind,
    items: readonly T[],
    idOf: (item: T) => string,
    was: (before: unknown) => T | null = (before) => before as T | null,
  ): T[] {
    const held = this.#heldBack.get(kind);
    if (!held || held.size === 0) return [...items];
    const out: T[] = [];
    for (const item of items) {
      const id = idOf(item);
      if (!held.has(id)) out.push(item);
      else {
        const before = was(held.get(id));
        if (before !== null) out.push(before);
      }
    }
    return out;
  }

  /** What the launcher lists, with nothing taken in shown before the
   *  swap. */
  readonly shown: LauncherShown = {
    quicklinks: () =>
      this.#shownOf('quicklink', this.#deps.store.quicklinks(), (l) => l.id),
    schemes: (): SchemeState => {
      const state = this.#deps.store.schemes();
      const custom = this.#shownOf<Scheme>(
        'scheme',
        state.custom,
        (one) => one.id,
      );
      const held = this.#heldBack.get('choice');
      const inUse = held?.has('scheme-in-use')
        ? (held.get('scheme-in-use') as Pick<
            SchemeState,
            'chosen' | 'appearance'
          >)
        : { chosen: state.chosen, appearance: state.appearance };
      return { ...state, ...inUse, custom };
    },
    windowSets: (): WindowSets => {
      const sets = this.#deps.store.windowSets();
      const before = (was: unknown) => was as WindowSet | null;
      return {
        layouts: this.#shownOf(
          'layout',
          sets.layouts,
          (one) => one.id,
          (was) => {
            const set = before(was);
            return set?.of === 'layout' ? set.layout : null;
          },
        ),
        commands: this.#shownOf(
          'layout',
          sets.commands,
          (one) => one.id,
          (was) => {
            const set = before(was);
            return set?.of === 'command' ? set.command : null;
          },
        ),
      };
    },
    workLists: (): WorkList[] =>
      this.#shownOf('session', this.#deps.store.workSessions().lists, (one) =>
        workListId(one.name),
      ),
  };

  #putChoice(read: NonNullable<ReturnType<typeof choiceOf>>): void {
    const { store } = this.#deps;
    switch (read.id) {
      case 'translate':
        store.saveTranslate(read.kept);
        return;
      case 'characters':
        store.saveCharacters(read.kept);
        return;
      case 'dictation-words':
        store.setSettings({ speakToTypeVocabulary: read.kept });
        return;
      case 'scheme-in-use':
        store.saveSchemes({ ...store.schemes(), ...read.kept });
        return;
    }
  }

  /** Deletes an item from the store, as a deletion finished after a stop
   *  does; nothing when it isn't there. */
  async #remove(kind: LauncherKind, id: string): Promise<void> {
    if (!this.#items(kind).has(id)) return;
    this.#quiet = { kind, id };
    try {
      this.#removeNow(kind, id);
    } finally {
      this.#quiet = null;
    }
  }

  #removeNow(kind: LauncherKind, id: string): void {
    const { store } = this.#deps;
    switch (kind) {
      case 'quicklink':
        store.removeQuicklink(id);
        return;
      case 'scheme': {
        const state = store.schemes();
        const custom = state.custom.filter((one) => one.id !== id);
        store.saveSchemes({ ...state, custom });
        return;
      }
      case 'layout': {
        const sets = store.windowSets();
        store.saveWindowSets({
          layouts: sets.layouts.filter((one) => one.id !== id),
          commands: sets.commands.filter((one) => one.id !== id),
        });
        return;
      }
      case 'session': {
        const kept = store.workSessions();
        store.saveWorkSessions({
          ...kept,
          lists: kept.lists.filter((one) => workListId(one.name) !== id),
        });
        return;
      }
      case 'choice':
        this.#clearChoice(id as Choice);
        return;
    }
  }

  #clearChoice(id: Choice): void {
    const { store } = this.#deps;
    switch (id) {
      case 'translate':
        store.saveTranslate({ pairs: [] });
        return;
      case 'characters':
        store.saveCharacters({ recents: [], own: {}, tone: null });
        return;
      case 'dictation-words':
        store.setSettings({ speakToTypeVocabulary: [] });
        return;
      case 'scheme-in-use': {
        const state = store.schemes();
        store.saveSchemes({
          ...state,
          chosen: DEFAULT_SCHEME_ID,
          appearance: 'dark',
        });
        return;
      }
    }
  }

  // ---- This Mac

  #place(): LauncherPlace {
    const apps = this.#deps.apps();
    return {
      roots: this.#deps.roots(),
      appPath: (bundleId) =>
        apps.find((app) => app.bundleId === bundleId)?.path ?? null,
      bundleOf: (path) =>
        apps.find((app) => app.path === path)?.bundleId ?? null,
    };
  }

  #characterSet(): CharacterSet {
    this.#characters ??= characterSet(CHARACTER_BASE, []);
    return this.#characters;
  }

  #log(line: string): void {
    try {
      this.#deps.log?.(line);
    } catch {
      // A log that fails is never the folder's problem.
    }
  }

  // ---- When each item changed, noted on this Mac

  #setTime(kind: Kind, id: string, at: number): void {
    const key = keyOf(kind, id);
    if (this.#times.get(key) === at) return;
    if (!this.#times.has(key) && this.#times.size >= MAX_TIMES) return;
    this.#times.set(key, at);
    this.#saveTimes();
  }

  #dropTime(kind: Kind, id: string): void {
    if (this.#times.delete(keyOf(kind, id))) this.#saveTimes();
  }

  #readTimes(): Promise<void> {
    this.#timesRead ??= this.#loadTimes().catch(() => {
      this.#log('The note of when things changed couldn’t be read.');
    });
    return this.#timesRead;
  }

  /** Reads the note an earlier run left. A time noted since the start
   *  wins over the note's. */
  async #loadTimes(): Promise<void> {
    const text = await readNote(this.#deps.notes, TIMES_FILE, MAX_TIMES_BYTES);
    if (text === null) return;
    let found: unknown;
    try {
      found = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof found !== 'object' || found === null) return;
    const { v, kinds } = found as Record<string, unknown>;
    if (v !== 1 || typeof kinds !== 'object' || kinds === null) return;
    for (const kind of LAUNCHER_KINDS) {
      if (!Object.hasOwn(kinds, kind)) continue;
      const times = (kinds as Record<string, unknown>)[kind];
      if (typeof times !== 'object' || times === null) continue;
      for (const [id, at] of Object.entries(times)) {
        if (this.#times.size >= MAX_TIMES) return;
        if (!isItemId(kind, id)) continue;
        if (kind === 'choice' && !CHOICES.includes(id as Choice)) continue;
        if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
          continue;
        }
        const key = keyOf(kind, id);
        if (!this.#times.has(key)) this.#times.set(key, at);
      }
    }
  }

  /** Writes the note as it is now, after the one read and any write under
   *  way; several changes at once are one write. */
  #saveTimes(): void {
    if (this.#timesDirty) return;
    this.#timesDirty = true;
    const write = async () => {
      await this.#readTimes();
      this.#timesDirty = false;
      const kinds: Record<string, Record<string, number>> = {};
      for (const [key, at] of this.#times) {
        const [kind, id] = key.split('\u0000') as [string, string];
        (kinds[kind] ??= {})[id] = at;
      }
      await writeNote(
        this.#deps.notes,
        TIMES_FILE,
        JSON.stringify({ v: 1, kinds }),
      );
    };
    this.#timesQueue = this.#timesQueue.then(write).catch(() => {
      this.#timesDirty = false;
      this.#log('The note of when things changed couldn’t be written.');
    });
  }
}

/** A kind's search list: the ids the launcher lists, made from the store,
 *  and put in place at once. The launcher draws each thing from the store
 *  itself, so putting the list in place tells it to draw them again. */
class KindList implements SearchList {
  #ids = new Set<string>();

  constructor(
    private readonly present: () => ReadonlySet<string>,
    private readonly listed: (ids: ReadonlySet<string> | null) => void,
    private readonly shown: () => void,
  ) {}

  async prepare(ids: ReadonlySet<string> | null): Promise<() => void> {
    const here = this.present();
    return () => {
      this.listed(ids);
      if (ids === null) {
        this.#ids = new Set(here);
      } else {
        for (const id of ids) {
          if (here.has(id)) this.#ids.add(id);
          else this.#ids.delete(id);
        }
      }
      try {
        this.shown();
      } catch {
        // Whoever draws them is told again at the next change.
      }
    };
  }

  drop(id: string): void {
    this.#ids.delete(id);
  }

  ids(): ReadonlySet<string> {
    return this.#ids;
  }
}
