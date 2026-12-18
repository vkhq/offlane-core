// Script commands: the person's own scripts, in one folder, as launcher
// commands. This runs programs, so it is strict about which: only regular
// files directly in that folder, the person's own, executable by them and
// writable by nobody else, of at most 1 MB, in a folder nobody else can
// change. Each runs only once the person has approved what is in it now: it
// is read and hashed again just before it starts, and a file that is new or
// has changed is asked about first. It runs as itself (no shell), with its
// arguments as separate entries, a small fixed environment, in a process
// group of its own that is killed after 30 seconds, when script commands are
// turned off, and as the app quits. The page names one only by a hash of its
// place (shared/folder/places.ts), the same on another Mac. Nothing is ever
// downloaded, and no script is shipped: the one file this writes is a new
// script's template, when the person asks.
// In the Offlane folder's scripts folder, a script that lost its executable
// mark on its way there (copied through a cloud folder or an archive, say)
// is still listed, and gets the mark back when the person approves it,
// never before.
// An inline script is run with nobody asking, to keep its row fresh: only
// while the launcher shows, only once it is approved, and stopped as the
// launcher hides.
// No Electron import, so unit tests can load it.
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, type FSWatcher, watch as watchFolder } from 'node:fs';
import {
  chmod,
  type FileHandle,
  lstat,
  open as openFile,
  readdir,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import type { PlaceRoots } from '../../../shared/folder/places';
import { scriptsFolderIn } from '../../../shared/folder/scripts';
import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import type { CheckedRun } from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import { rankScored } from '../../../shared/launcher/rank';
import {
  checkScriptArgs,
  cleanOutput,
  interpreterOf,
  lastLine,
  MAX_INLINE_SCRIPTS,
  MAX_INLINE_TEXT,
  MAX_SCRIPT_BYTES,
  MAX_SCRIPT_FALLBACKS,
  MAX_SCRIPT_OUTPUT,
  MAX_SCRIPTS,
  newScriptNames,
  parseScriptMeta,
  SCRIPT_HEAD_BYTES,
  SCRIPT_TIMEOUT_MS,
  scriptFallbackIdOf,
  scriptFallbackItemId,
  scriptIdOf,
  scriptItemId,
  scriptTemplate,
  typedArgument,
  WHOLE_ESCAPE,
  type ScriptMeta,
} from '../../../shared/launcher/scripts';
import type {
  LauncherItem,
  RunDone,
  RunResult,
  ScoredItem,
} from '../../../shared/launcher/types';
import type { DetailView, FormField } from '../../../shared/launcher/views';
import type { ScriptsHeld } from '../../folder/saver';
import { scriptIdOfPlace } from '../../folder/scripts';
import type { Learnt } from '../search';
import type { Views } from '../views';
import { stopChild } from '../../signal';

/** The only programs a script finds by name, wherever it is run from. */
export const SCRIPT_PATH =
  '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin';

/** How long after the folder changes it is read again. */
const SETTLE_MS = 300;
/** How much of its errors is kept, to say the last line. */
const ERRORS_KEPT = 4096;
/** How often what a script writes is sent to its view, at most. */
const STREAM_MS = 50;
/** After it ends, how long what it wrote last has to arrive. */
const DRAIN_MS = 200;
/** The most a partial escape code is held back to be whole. */
const HELD_BACK = 256;

/**
 * How a script is opened: never through a link (it was found where it
 * really is, and one put in its place since isn't followed), and without
 * waiting, so a named pipe put in the folder can't hold the launcher up.
 */
const OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** A file's name, as it is shown when asking whether to trust it: one line,
 *  with nothing in it that changes how the rest is shown, and not too long. */
function shownName(name: string): string {
  const plain = name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > 60 ? `${plain.slice(0, 59)}…` : plain;
}

/** A script that is listed. */
interface Script {
  id: string;
  /** Its real path, inside the folder. */
  file: string;
  /** Its file name, to say which it is. */
  name: string;
  meta: ScriptMeta;
  /** The program its first line names, if any. */
  interpreter: string | null;
}

/** One entry of the folder, as it was checked. */
type Checked = Script | 'folder' | 'plain' | 'unusable';

/** What one reading of the folder found: the commands, every file by
 *  name, and the files that can't be used, by name. */
interface Listing {
  scripts: Script[];
  files: string[];
  unusable: string[];
}

/** A script that is listed, as those listing it learn of it. */
export interface ListedScript {
  id: string;
  /** Its real path. */
  file: string;
}

/** What is there now, read and hashed, through one handle. */
interface Read {
  hash: string;
  /** Whether it is marked to run by its owner. */
  marked: boolean;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/** How a run ended. */
type Ending =
  | { kind: 'exit'; code: number }
  | { kind: 'signal'; signal: string }
  | { kind: 'timeout' }
  | { kind: 'spawn'; code: string };

export interface ScriptDeps {
  /** The folder its scripts are in; null while script commands are off. */
  folder: () => string | null;
  /** The Offlane folder, while one is in use: scripts inside it are named
   *  by their place in it, and in its scripts folder a script that lost
   *  its executable mark gets it back when approved. */
  offlaneFolder?: () => string | null;
  /** The home folder, which scripts in it are named from. */
  home?: () => string;
  /** The scripts listed, each time the folder is read: so what was kept
   *  of an id a script had before can follow it. */
  found?: (listed: readonly ListedScript[]) => void;
  /** The SHA-256 of what was approved of the script at a path, if any. */
  approved: (file: string) => string | undefined;
  approve: (file: string, hash: string) => void;
  views: Pick<Views, 'push' | 'pushForm' | 'patch'>;
  /** What the launcher learnt from use, with aliases, for ranking. */
  learnt: () => Learnt;
  recordUse: (itemId: string, query: string) => void;
  hidePanel: () => Promise<void>;
  /** Whether the panel is showing, to say something in it. */
  visible: () => boolean;
  /** Says something with the panel hidden. */
  tell: (title: string, body: string) => void;
  /** The person's user id: only their own files are run. */
  uid?: () => number;
  now?: () => number;
  /** The second lines of rows that have changed, by item id: what inline
   *  scripts said last. */
  said?: (subtitles: Record<string, string>) => void;
  /** For tests: how long a run may take, the folder's watcher, and what
   *  waits before an inline script is run again. */
  timeoutMs?: number;
  watch?: typeof watchFolder;
  timers?: Waits;
}

/** Something that calls back later, and can be told not to. */
export interface Waits {
  set: (call: () => void, ms: number) => unknown;
  clear: (wait: unknown) => void;
}

const realWaits: Waits = {
  set: (call, ms) => {
    const wait = setTimeout(call, ms);
    wait.unref?.();
    return wait;
  },
  clear: (wait) => clearTimeout(wait as ReturnType<typeof setTimeout>),
};

/** What a script's row says under its title until it has said something. */
const SCRIPT_SUBTITLE = 'Script';

export class ScriptCommands {
  private readonly scripts = new Map<string, Script>();
  /** The folder as it really is, once read. */
  private folderReal: string | null = null;
  /** Why nothing in the folder can be listed, if so. */
  private problem: string | null = null;
  /** Whether the folder is the Offlane folder's scripts folder, where a
   *  script that lost its executable mark is listed. */
  private restoresMark = false;
  /** What the Offlane folder's scripts folder held at the last reading,
   *  while it is the one in use. */
  private inFolder: ScriptsHeld | null = null;
  private watcher: FSWatcher | null = null;
  /** Read again on the next show: watching failed, or it isn't watched. */
  private stale = true;
  private settle: ReturnType<typeof setTimeout> | null = null;
  /** Rises with each reading, and when turned off: an older one is dropped. */
  private reading = 0;
  private scanning: Promise<void> | null = null;
  /** Rows handed to the page this show: only those can be acted on. */
  private readonly handed = new Set<string>();
  /** What is running, by script. */
  private readonly running = new Map<string, ChildProcess>();
  /** Scripts being checked just before they start: taken at once, so two
   *  asks at the same moment can't both start one. */
  private readonly starting = new Set<string>();
  /** Rises each time everything running is stopped: a script still being
   *  checked then never starts, so none slips past a quit or turning off. */
  private stops = 0;
  /** What each inline script said last, by script: its row's second line. */
  private readonly lines = new Map<string, string>();
  /** Inline scripts waiting to be run again, by script. */
  private readonly waits = new Map<string, unknown>();
  /** Inline scripts run already this show, so each is run once as it shows. */
  private readonly fresh = new Set<string>();
  /** Scripts running to keep their rows fresh: stopped as the panel hides. */
  private readonly unasked = new Set<string>();
  private showing = false;
  /** Rises each time the panel shows or hides: a run that began in another
   *  show doesn't go on refreshing in this one. */
  private shows = 0;
  private readonly confirm: Confirm;

  constructor(private readonly deps: ScriptDeps) {
    this.confirm = new Confirm(deps.now);
  }

  private uid(): number {
    return (this.deps.uid ?? (() => process.getuid?.() ?? -1))();
  }

  // ---- The folder

  /** Watches the folder as it is set now, and reads it; or, with none, lets
   *  everything go. */
  async sync(): Promise<void> {
    this.unwatch();
    const folder = this.deps.folder();
    if (!folder) {
      this.stop();
      return;
    }
    try {
      this.watcher = (this.deps.watch ?? watchFolder)(
        folder,
        { persistent: false },
        () => this.changed(),
      );
      this.watcher.on('error', (error) => {
        console.warn('[launcher] The scripts folder isn’t watched:', error);
        this.unwatch();
        this.stale = true;
      });
      this.stale = false;
    } catch {
      // Read again each time the launcher shows instead.
      this.watcher = null;
      this.stale = true;
    }
    await this.scan();
  }

  /** Something in the folder changed: it is read again once that settles. */
  private changed(): void {
    if (this.settle) clearTimeout(this.settle);
    this.settle = setTimeout(() => {
      this.settle = null;
      this.scan().catch((error) =>
        console.error('[launcher] The scripts folder couldn’t be read:', error),
      );
    }, SETTLE_MS);
    this.settle.unref?.();
  }

  /** The panel shows: the folder is read again if it isn't watched. */
  refresh(): void {
    if (!this.stale || !this.deps.folder()) return;
    this.scan().catch((error) =>
      console.error('[launcher] The scripts folder couldn’t be read:', error),
    );
  }

  private unwatch(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.settle) clearTimeout(this.settle);
    this.settle = null;
  }

  /** Turned off: no watching, nothing listed, and nothing left running. */
  stop(): void {
    this.unwatch();
    this.reading += 1;
    this.scripts.clear();
    this.handed.clear();
    this.folderReal = null;
    this.problem = null;
    this.inFolder = null;
    this.stale = true;
    this.lines.clear();
    this.killAll();
  }

  /** Reads the folder: which of its files are commands. If it is read again
   *  meanwhile, done when that is, as only the last reading is kept. */
  scan(): Promise<void> {
    const reading = ++this.reading;
    const scanning: Promise<void> = this.scanNow(reading)
      .then(() => {
        const latest = this.scanning;
        return latest !== scanning ? (latest ?? undefined) : undefined;
      })
      .finally(() => {
        if (this.scanning === scanning) this.scanning = null;
      });
    this.scanning = scanning;
    return scanning;
  }

  private async scanNow(reading: number): Promise<void> {
    const folder = this.deps.folder();
    const found = new Map<string, Script>();
    let real: string | null = null;
    let problem: string | null = null;
    let restoresMark = false;
    let listing: Listing | null = null;
    if (folder) {
      try {
        real = await realpath(folder);
        problem = this.folderProblem(await stat(real));
      } catch {
        problem =
          'The scripts folder isn’t there. Choose another in Settings › Launcher.';
      }
      if (real && !problem) {
        const roots = await this.roots();
        restoresMark =
          roots.folder !== null &&
          (await realpath(scriptsFolderIn(roots.folder)).catch(() => null)) ===
            real;
        listing = await this.list(real, roots, restoresMark);
        for (const script of listing.scripts) {
          if (found.size >= MAX_SCRIPTS) break;
          found.set(script.id, script);
        }
      }
    }
    // Turned off, or read again, meanwhile.
    if (reading !== this.reading) return;
    this.folderReal = problem ? null : real;
    this.problem = problem;
    this.restoresMark = restoresMark;
    // What the Offlane folder's scripts folder holds, for its owner: only
    // while it is the folder in use.
    this.inFolder =
      restoresMark && listing
        ? {
            files: listing.files,
            listed: [...found.values()].map(({ file }) => path.basename(file)),
            unusable: listing.unusable,
          }
        : null;
    this.scripts.clear();
    for (const [id, script] of found) this.scripts.set(id, script);
    this.keepFresh();
    if (found.size > 0) {
      try {
        this.deps.found?.(
          [...found.values()].map(({ id, file }) => ({ id, file })),
        );
      } catch (error) {
        console.error(
          '[launcher] Scripts’ ids couldn’t be carried over:',
          error,
        );
      }
    }
  }

  /** The places scripts are named from, as they really are. */
  private async roots(): Promise<PlaceRoots> {
    const home = (this.deps.home ?? homedir)();
    const offlane = this.deps.offlaneFolder?.() ?? null;
    return {
      home: await realpath(home).catch(() => home),
      folder: offlane ? await realpath(offlane).catch(() => null) : null,
    };
  }

  /** Why nothing in a folder is run, if so: it isn't one, or someone else
   *  could change what is in it. */
  private folderProblem(info: {
    isDirectory(): boolean;
    uid: number;
    mode: number;
  }): string | null {
    if (!info.isDirectory()) {
      return 'The scripts folder isn’t a folder. Choose another in Settings › Launcher.';
    }
    if (info.uid !== this.uid() || (info.mode & 0o022) !== 0) {
      return 'Others can change what is in the scripts folder, so nothing in it is run. Choose a folder only you can change.';
    }
    return null;
  }

  /** The commands in a folder, by name: its own files only, each checked. */
  private async list(
    folder: string,
    roots: PlaceRoots,
    restoresMark: boolean,
  ): Promise<Listing> {
    const names = (await readdir(folder).catch(() => [] as string[]))
      .filter((name) => !name.startsWith('.'))
      .sort();
    const seen = new Set<string>();
    const listing: Listing = { scripts: [], files: [], unusable: [] };
    for (const name of names) {
      if (listing.scripts.length >= MAX_SCRIPTS) {
        // Past the most listed, only counted.
        const info = await lstat(path.join(folder, name)).catch(() => null);
        if (info && !info.isDirectory()) listing.files.push(name);
        continue;
      }
      const checked = await this.check(folder, name, roots, restoresMark).catch(
        (): Checked => 'unusable',
      );
      if (checked === 'folder') continue;
      listing.files.push(name);
      if (checked === 'unusable') listing.unusable.push(name);
      if (typeof checked !== 'object' || seen.has(checked.file)) continue;
      seen.add(checked.file);
      listing.scripts.push(checked);
    }
    return listing;
  }

  /** One of the folder's entries: a command, where it really is is still
   *  directly in the folder and it passes fileProblem; a folder; a plain
   *  file, which says nothing of itself; or a file that can't be used. */
  private async check(
    folder: string,
    name: string,
    roots: PlaceRoots,
    restoresMark: boolean,
  ): Promise<Checked> {
    const file = await realpath(path.join(folder, name));
    if (path.dirname(file) !== folder) return 'unusable';
    const handle = await openFile(file, OPEN_FLAGS);
    try {
      const info = await handle.stat();
      if (info.isDirectory()) return 'folder';
      if (this.fileProblem(info, restoresMark)) return 'unusable';
      const head = Buffer.alloc(SCRIPT_HEAD_BYTES);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const text = head.subarray(0, bytesRead).toString('utf8');
      const meta = parseScriptMeta(text);
      if (!meta) return 'plain';
      return {
        id: scriptIdOfPlace(file, roots),
        file,
        name: shownName(path.basename(file)),
        meta,
        interpreter: interpreterOf(text),
      };
    } finally {
      await handle.close();
    }
  }

  /** Why a file isn't run, if it isn't: not a regular file, not the
   *  person's, not executable by them (unless its mark is given back when
   *  it is approved), writable by others, or too big. */
  private fileProblem(
    info: {
      isFile(): boolean;
      uid: number;
      mode: number;
      size: number;
    },
    restoresMark = this.restoresMark,
  ): string | null {
    if (!info.isFile()) return 'It isn’t a file';
    if (info.uid !== this.uid()) return 'It isn’t yours';
    if ((info.mode & 0o100) === 0 && !restoresMark)
      return 'It can’t be run: it isn’t executable';
    if ((info.mode & 0o022) !== 0) return 'Others can change it';
    if (info.size > MAX_SCRIPT_BYTES) return 'It is over 1 MB';
    return null;
  }

  // ---- Finding

  /**
   * Reads the folder again and says what the Offlane folder's scripts
   * folder holds, for that folder's owner; null while script commands use
   * another folder, or none.
   */
  async readFolder(): Promise<ScriptsHeld | null> {
    if (!this.deps.folder()) return null;
    await this.scan();
    return this.inFolder;
  }

  /** The ids listed now. */
  ids(): ReadonlySet<string> {
    return new Set(this.scripts.keys());
  }

  /** How many are listed, and why none can be, if so: for Settings. */
  status(): { count: number; problem?: string } {
    return {
      count: this.scripts.size,
      ...(this.problem && { problem: this.problem }),
    };
  }

  /**
   * The scripts listed whose content isn't approved on this Mac: new ones,
   * those changed since, and those that lost their executable mark. Each is
   * read and hashed as a run would, nothing more: nothing is approved or
   * changed. One that can't be read now isn't counted, as running it would
   * say what is wrong. At most `max`.
   */
  async unapproved(max: number): Promise<{ itemId: string; title: string }[]> {
    const found: { itemId: string; title: string }[] = [];
    // As listed now: a reading of the folder meanwhile changes the map.
    for (const script of Array.from(this.scripts.values())) {
      if (found.length >= max) break;
      const before = this.deps.approved(script.file);
      let now: Read;
      try {
        now = await this.read(script);
      } catch {
        continue;
      }
      if (before === now.hash && now.marked) continue;
      found.push({ itemId: scriptItemId(script.id), title: script.meta.title });
    }
    return found;
  }

  /** Scripts matching what is typed in the launcher, ranked as the rest. */
  search(text: string): ScoredItem[] {
    if (!text.trim() || this.scripts.size === 0) return [];
    const items = [...this.scripts.values()].map((script) => this.item(script));
    const learnt = this.deps.learnt();
    const found = rankScored(
      text,
      items,
      { ...learnt, now: (this.deps.now ?? Date.now)() },
      MAX_SCRIPTS,
    );
    for (const { item } of found) this.handed.add(item.id);
    return found;
  }

  private item(script: Script): LauncherItem {
    return {
      id: scriptItemId(script.id),
      source: 'script',
      title: script.meta.title,
      subtitle: this.lines.get(script.id) ?? SCRIPT_SUBTITLE,
      ...(script.meta.icon && { symbol: script.meta.icon }),
      actions: [...ITEM_ACTIONS.script],
    };
  }

  /**
   * The scripts offered for what was typed, whatever it is, after the
   * results: by name, a few at most. ↵ on one gives it what was typed.
   */
  fallbacks(): LauncherItem[] {
    const items = [...this.scripts.values()]
      .filter((script) => script.meta.fallback)
      .slice(0, MAX_SCRIPT_FALLBACKS)
      .map((script): LauncherItem => ({
        id: scriptFallbackItemId(script.id),
        source: 'fallback',
        title: script.meta.title,
        subtitle: SCRIPT_SUBTITLE,
        ...(script.meta.icon && { symbol: script.meta.icon }),
        actions: [...ITEM_ACTIONS.fallback],
      }));
    for (const { id } of items) this.handed.add(id);
    return items;
  }

  /** Whether the page was handed this row this show. */
  has(itemId: string): boolean {
    return this.handed.has(itemId) && this.byItem(itemId) !== undefined;
  }

  /** A script's own row, by its item id, handed out so it can be acted on
   *  as one found is; null if no script listed has that id. A row offered
   *  for what was typed is never one: it needs something typed. */
  row(itemId: string): LauncherItem | null {
    const id = scriptIdOf(itemId);
    const script = id === null ? undefined : this.scripts.get(id);
    if (!script) return null;
    this.handed.add(itemId);
    return this.item(script);
  }

  /** Lets a script's hotkey act on it as on one handed out. */
  admit(itemId: string): void {
    if (this.byItem(itemId)) this.handed.add(itemId);
  }

  /** A listed script's title, for its alias and hotkey. */
  titleOf(itemId: string): string | null {
    return this.byItem(itemId)?.meta.title ?? null;
  }

  /** The script behind a row: its own, or the one it has for what was
   *  typed, which only a script that asks to be offered so has. */
  private byItem(itemId: string): Script | undefined {
    const typed = scriptFallbackIdOf(itemId);
    if (typed === null) return this.scripts.get(scriptIdOf(itemId) ?? '');
    const script = this.scripts.get(typed);
    return script?.meta.fallback ? script : undefined;
  }

  /** The panel has hidden: what was handed out is forgotten, and nothing
   *  goes on running to keep a row fresh that nobody sees. */
  clear(): void {
    this.handed.clear();
    this.rest();
  }

  /** The panel has hidden with its place kept: what was handed out can
   *  still be run as it shows again, but nothing goes on running to keep a
   *  row fresh meanwhile. */
  rest(): void {
    this.showing = false;
    this.shows += 1;
    this.fresh.clear();
    this.dropWaits();
    for (const id of this.unasked) {
      const child = this.running.get(id);
      if (child) killGroup(child);
    }
  }

  // ---- Inline rows

  /** The panel shows: each inline script is run once now, and again as
   *  often as it asks while the panel stays. */
  shown(): void {
    this.showing = true;
    this.shows += 1;
    this.keepFresh();
  }

  private dropWaits(): void {
    const { clear } = this.deps.timers ?? realWaits;
    for (const wait of this.waits.values()) clear(wait);
    this.waits.clear();
  }

  /** The scripts whose rows are kept fresh: the first few inline ones. */
  private inline(): Script[] {
    return [...this.scripts.values()]
      .filter((script) => script.meta.mode === 'inline')
      .slice(0, MAX_INLINE_SCRIPTS);
  }

  /** Holds what is kept fresh to the scripts there are now: what one that
   *  is gone said is forgotten, and one not run yet this show is run. */
  private keepFresh(): void {
    const inline = this.inline();
    const ids = new Set(inline.map(({ id }) => id));
    for (const id of this.lines.keys()) {
      if (!ids.has(id)) this.lines.delete(id);
    }
    const { clear } = this.deps.timers ?? realWaits;
    for (const [id, wait] of this.waits) {
      if (ids.has(id)) continue;
      clear(wait);
      this.waits.delete(id);
    }
    if (!this.showing) return;
    for (const script of inline) {
      if (this.fresh.has(script.id) || this.waits.has(script.id)) continue;
      this.freshen(script).catch((error) =>
        console.error('[launcher] An inline script failed:', error),
      );
    }
  }

  /**
   * Runs an inline script that nobody asked for, to say what it says in
   * its row. Only one that is approved as it is now: one that is new or has
   * changed waits for the person to run it, and says nothing meanwhile.
   */
  private async freshen(script: Script): Promise<void> {
    const { id } = script;
    this.fresh.add(id);
    if (this.busy(id)) return;
    // Never approved: nothing to read, and the person's own ↵ isn't held up.
    if (this.deps.approved(script.file) === undefined) {
      this.say(id, null);
      return;
    }
    const { stops, shows } = this;
    this.starting.add(id);
    try {
      await this.verify(script);
    } catch {
      this.starting.delete(id);
      this.say(id, null);
      return;
    }
    // Hidden, or turned off, while it was read.
    const folder = this.folderReal;
    if (!this.showing || shows !== this.shows || !folder) {
      this.starting.delete(id);
      return;
    }
    this.unasked.add(id);
    const result = await this.launch(script, [], folder, stops).finally(() =>
      this.unasked.delete(id),
    );
    // Stopped as the panel hid: what it said so far is no answer. If the
    // panel shows again already, it is run for that show.
    if (shows !== this.shows) {
      this.fresh.delete(id);
      this.keepFresh();
      return;
    }
    this.took(script, result);
  }

  /** An inline script ended: its last line is its row's second line, and
   *  if it asks to be run again, it is, while this show lasts. */
  private took(
    script: Script,
    {
      output,
      ending,
      errors,
    }: { output: string; ending: Ending; errors: string },
  ): void {
    const { id } = script;
    const now = this.scripts.get(id);
    if (now?.meta.mode !== 'inline') return;
    const failed = this.whatWentWrong(script, ending, errors) !== null;
    this.say(
      id,
      failed ? 'Couldn’t refresh' : lastLine(output, MAX_INLINE_TEXT) || null,
    );
    const { refreshMs } = now.meta;
    if (!this.showing || refreshMs === undefined) return;
    const { set, clear } = this.deps.timers ?? realWaits;
    if (this.waits.has(id)) clear(this.waits.get(id));
    const { shows } = this;
    this.waits.set(
      id,
      set(() => {
        this.waits.delete(id);
        const again = this.scripts.get(id);
        if (!this.showing || shows !== this.shows) return;
        if (again?.meta.mode !== 'inline') return;
        this.freshen(again).catch((error) =>
          console.error('[launcher] An inline script failed:', error),
        );
      }, refreshMs),
    );
  }

  /** Keeps what an inline script said, or forgets it, and tells the face
   *  if its row has changed. */
  private say(id: string, line: string | null): void {
    if ((this.lines.get(id) ?? null) === line) return;
    if (line === null) this.lines.delete(id);
    else this.lines.set(id, line);
    this.deps.said?.({ [scriptItemId(id)]: line ?? SCRIPT_SUBTITLE });
  }

  // ---- Running

  /**
   * Runs one the page or a hotkey asked for. One that is new or has changed
   * since it was approved is asked about first, by its file's name: the
   * second ↵ approves what was shown, and runs it. A hotkey runs only one
   * that is approved. One that asks for arguments has them filled in first.
   */
  async run(
    run: Extract<CheckedRun, { kind: 'script' }>,
    { hotkey = false }: { hotkey?: boolean } = {},
  ): Promise<RunResult> {
    const script = this.need(run.id);
    const { title } = script.meta;
    if (this.busy(script.id)) throw new Error(`${title} is still running`);
    // Asked before everything is stopped (a quit), it never starts after.
    const stops = this.stops;
    const asked = await this.trust(script, hotkey);
    if (asked) return asked;
    if (script.meta.arguments.length === 0) {
      return this.start(script, [], run.query, stops);
    }
    return this.ask(script, run.query);
  }

  /**
   * Runs one offered for what was typed, with that as its only argument:
   * nothing is asked for. Approved first as any other is. Its use isn't
   * learnt: what was typed found nothing, and says nothing of the script.
   */
  async runTyped(itemId: string, typed: string): Promise<RunResult> {
    const script = this.need(scriptFallbackIdOf(itemId) ?? '');
    const { title, fallback } = script.meta;
    if (!fallback) throw new Error(`${title} isn’t offered for what is typed`);
    const text = typedArgument(typed);
    if (text === null) throw new Error('Type something first');
    if (this.busy(script.id)) throw new Error(`${title} is still running`);
    const stops = this.stops;
    const asked = await this.trust(script, false);
    if (asked) return asked;
    return this.start(script, [text], null, stops);
  }

  /** Asks about one that is new or has changed since it was approved; null
   *  once what is there now is approved. */
  private async trust(
    script: Script,
    hotkey: boolean,
  ): Promise<RunDone | null> {
    const now = await this.read(script);
    const before = this.deps.approved(script.file);
    if (before === now.hash && now.marked) return null;
    if (hotkey) {
      throw new Error(
        `Run ${script.meta.title} from the launcher first, to approve it`,
      );
    }
    if (!this.confirm.ask(`${script.id} ${now.hash}`)) {
      const why =
        before !== now.hash
          ? before
            ? 'has changed'
            : 'is new'
          : 'isn’t marked to run';
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: `“${script.name}” ${why}: press ↵ again to trust it and run it`,
      };
    }
    this.deps.approve(script.file, now.hash);
    if (!now.marked) await this.mark(script, now);
    return null;
  }

  /**
   * Gives a script that lost its executable mark its mark back, once the
   * person approved it: through one handle, only if it is still the file
   * that was read, and only for its owner; nothing else of its mode is
   * given, and writing by others is taken away.
   */
  private async mark(script: Script, read: Read): Promise<void> {
    const { title } = script.meta;
    let handle: FileHandle;
    try {
      handle = await openFile(script.file, OPEN_FLAGS);
    } catch {
      throw new Error(`${title} isn’t there any more`);
    }
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.uid !== this.uid() ||
        info.dev !== read.dev ||
        info.ino !== read.ino ||
        info.size !== read.size ||
        info.mtimeMs !== read.mtimeMs
      ) {
        throw new Error(
          `${title} changed as it was about to run. Run it again.`,
        );
      }
      try {
        await handle.chmod((info.mode & 0o755) | 0o100);
      } catch {
        throw new Error(`${title} couldn’t be marked to run`);
      }
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * Writes a new script to the folder, from the template, and reads the
   * folder again so it is listed: where it is, to be opened and changed.
   * Never over a file that is there. Refused while script commands are off,
   * or while nothing in the folder would be run.
   */
  async create(): Promise<string> {
    if (!this.deps.folder()) {
      throw new Error('Turn on script commands in Settings › Launcher first');
    }
    await this.scanning;
    if (this.problem) throw new Error(this.problem);
    const folder = this.folderReal;
    if (!folder) throw new Error('The scripts folder isn’t ready. Try again.');
    for (const [index, name] of newScriptNames().entries()) {
      const file = path.join(folder, name);
      try {
        // Only if nothing is there, a link included; and the person's alone.
        await writeFile(file, scriptTemplate(index + 1), {
          flag: 'wx',
          mode: 0o700,
        });
        await chmod(file, 0o700);
      } catch (error) {
        if (codeOf(error) === 'EEXIST') continue;
        throw new Error('The new script couldn’t be written', { cause: error });
      }
      await this.scan();
      return file;
    }
    throw new Error('There are too many new scripts. Rename one first.');
  }

  private busy(id: string): boolean {
    return this.running.has(id) || this.starting.has(id);
  }

  private need(id: string): Script {
    const script = this.scripts.get(id);
    if (!script) throw new Error('That script isn’t there any more');
    return script;
  }

  private ask(script: Script, query: string): RunResult {
    const wanted = script.meta.arguments;
    const fields = wanted.map((argument, index): FormField => ({
      id: `arg${index}`,
      kind: 'text',
      label: argument.placeholder,
      value: '',
      required: !argument.optional,
    }));
    return this.deps.views.pushForm(
      { type: 'form', title: script.meta.title, fields, submit: 'Run Script' },
      (values) => {
        const args = checkScriptArgs(
          wanted.map((_, index) => values[`arg${index}`]),
          wanted,
        );
        if (!args) {
          return {
            kind: 'errors',
            errors: Object.fromEntries(
              wanted.flatMap((argument, index) =>
                !argument.optional && !values[`arg${index}`]
                  ? [[`arg${index}`, 'Required']]
                  : [],
              ),
            ),
          };
        }
        return this.start(this.need(script.id), args, query);
      },
    );
  }

  /**
   * Reads what is at its path now, through one handle, and hashes it: what
   * is checked is what is hashed. Throws if it isn't a command any more.
   */
  private async read(script: Script): Promise<Read> {
    let handle: FileHandle;
    try {
      if ((await realpath(script.file)) !== script.file)
        throw new Error('moved');
      handle = await openFile(script.file, OPEN_FLAGS);
    } catch {
      throw new Error(`${script.meta.title} isn’t there any more`);
    }
    try {
      const info = await handle.stat();
      const problem = this.fileProblem(info);
      if (problem)
        throw new Error(`${script.meta.title} can’t be run. ${problem}.`);
      const hash = createHash('sha256');
      const chunk = Buffer.alloc(64 * 1024);
      let total = 0;
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_SCRIPT_BYTES) {
          throw new Error(
            `${script.meta.title} can’t be run. It is over 1 MB.`,
          );
        }
        hash.update(chunk.subarray(0, bytesRead));
      }
      return {
        hash: hash.digest('hex'),
        marked: (info.mode & 0o100) !== 0,
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
      };
    } finally {
      await handle.close();
    }
  }

  /**
   * Starts one, read and hashed again just before: what runs must be what
   * was approved, still the same file at the same place.
   */
  private async start(
    script: Script,
    args: string[],
    /** What was typed, to learn from; null for a run that isn't learnt. */
    query: string | null,
    stops = this.stops,
  ): Promise<RunResult> {
    const { title, mode } = script.meta;
    if (this.busy(script.id)) throw new Error(`${title} is still running`);
    this.starting.add(script.id);
    try {
      await this.verify(script);
    } catch (error) {
      this.starting.delete(script.id);
      throw error;
    }
    if (query !== null) this.deps.recordUse(scriptItemId(script.id), query);
    const folder = this.folderReal ?? '';
    if (mode === 'full') return this.runInView(script, args, folder, stops);
    if (mode === 'silent') {
      await this.deps.hidePanel();
      // Turned off while the panel went.
      if (this.folderReal !== folder) {
        this.starting.delete(script.id);
        throw new Error('Script commands were turned off');
      }
    }
    // Run by the person, so not again as the panel shows.
    if (mode === 'inline') this.fresh.add(script.id);
    const ran = await this.launch(script, args, folder, stops);
    const { output, ending, errors, dropped } = ran;
    const problem = this.whatWentWrong(script, ending, errors);
    const said = problem ?? (lastLine(output) || null);
    const note = dropped && !problem ? ' (output past 1 MB was dropped)' : '';
    if (mode === 'inline') this.took(script, ran);
    if (mode === 'silent' || !this.deps.visible()) {
      if (said) this.deps.tell(title, `${said}${note}`);
      return { kind: 'done', hide: mode === 'silent' };
    }
    // Its row says it; only what went wrong needs a note as well.
    if (mode === 'inline' && !problem) return { kind: 'done', hide: false };
    return {
      kind: 'done',
      hide: false,
      toast: said ? `${said}${note}` : `${title} is done`,
    };
  }

  /** What runs must be what was approved, still the same file at the same
   *  place in the folder: read and hashed again, just before. */
  private async verify(script: Script): Promise<void> {
    const { title } = script.meta;
    const read = await this.read(script);
    if (this.deps.approved(script.file) !== read.hash) {
      throw new Error(`${title} has changed. Run it again to approve it.`);
    }
    if (!read.marked) {
      throw new Error(
        `${title} isn’t marked to run. Run it again to trust it.`,
      );
    }
    const folder = this.folderReal;
    if (!folder || path.dirname(script.file) !== folder) {
      throw new Error(`${title} isn’t in the scripts folder any more`);
    }
    // Swapped since it was read: not the same file.
    const now = await lstat(script.file);
    if (
      !now.isFile() ||
      now.dev !== read.dev ||
      now.ino !== read.ino ||
      now.size !== read.size ||
      now.mtimeMs !== read.mtimeMs
    ) {
      throw new Error(`${title} changed as it was about to run. Run it again.`);
    }
  }

  /** Full output: a view, its text streamed into it. Leaving it doesn't stop
   *  the script, but nothing more is said. */
  private runInView(
    script: Script,
    args: string[],
    folder: string,
    stops: number,
  ): RunResult {
    const view: DetailView = {
      type: 'detail',
      title: script.meta.title,
      markdown: '',
      text: '',
      metadata: [
        { label: 'Script', value: script.name },
        { label: 'Status', value: 'Running' },
      ],
    };
    const pushed = this.deps.views.push(view);
    let open = true;
    let pending = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      if (!open || !pending) return;
      open = this.deps.views.patch(pushed.viewId, {
        op: 'append-text',
        payload: pending,
      });
      pending = '';
    };
    this.launch(script, args, folder, stops, (text) => {
      if (!open) return;
      pending += text;
      timer ??= setTimeout(flush, STREAM_MS);
    })
      .then(({ output, ending, errors, dropped }) => {
        if (timer) clearTimeout(timer);
        flush();
        if (!open) return;
        const problem = this.whatWentWrong(script, ending, errors);
        this.deps.views.patch(pushed.viewId, {
          op: 'replace',
          payload: {
            ...view,
            text: output,
            metadata: [
              { label: 'Script', value: script.name },
              { label: 'Status', value: problem ?? 'Finished' },
              ...(dropped
                ? [
                    {
                      label: 'Output',
                      value: 'Past 1 MB, the rest was dropped',
                    },
                  ]
                : []),
            ],
          },
        });
      })
      .catch((error) =>
        console.error('[launcher] A script’s view failed:', error),
      );
    return pushed;
  }

  /**
   * Runs one: its real path, with no shell, its arguments as separate
   * entries, in the folder, in a process group of its own, with only PATH,
   * HOME and LANG. Its output (and errors) as text, at most 1 MB; the last
   * of its errors on their own, to say what went wrong.
   */
  private launch(
    script: Script,
    args: string[],
    folder: string,
    stops: number,
    onText?: (text: string) => void,
  ): Promise<{
    output: string;
    ending: Ending;
    errors: string;
    dropped: boolean;
  }> {
    return new Promise((resolve) => {
      let output = '';
      let errors = '';
      let bytes = 0;
      let dropped = false;
      let held = '';
      let ending: Ending | null = null;
      let timedOut = false;
      let finished = false;
      const decoders = {
        out: new StringDecoder('utf8'),
        err: new StringDecoder('utf8'),
      };
      /** Shows text as it comes, but an escape code cut in two only once it
       *  is whole, so none of it is shown as text. */
      const show = (text: string, last = false) => {
        let all = held + text;
        held = '';
        const escape = all.lastIndexOf('\x1b');
        if (!last && escape >= 0 && all.length - escape < HELD_BACK) {
          const tail = all.slice(escape);
          if (!WHOLE_ESCAPE.test(tail)) {
            held = tail;
            all = all.slice(0, escape);
          }
        }
        const clean = cleanOutput(all);
        output += clean;
        if (clean) onText?.(clean);
      };
      const take = (chunk: Buffer, stream: 'out' | 'err') => {
        if (stream === 'err') {
          errors = (errors + chunk.toString('utf8')).slice(-ERRORS_KEPT);
        }
        if (bytes >= MAX_SCRIPT_OUTPUT) {
          dropped = true;
          return;
        }
        const piece = chunk.subarray(0, MAX_SCRIPT_OUTPUT - bytes);
        if (piece.length < chunk.length) dropped = true;
        bytes += piece.length;
        show(decoders[stream].write(piece));
      };
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.running.delete(script.id);
        show(decoders.out.end() + decoders.err.end(), true);
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        // What it started and left running goes with it: nothing of a
        // script's is left that quitting or turning this off couldn't stop.
        if (child) killGroup(child, false);
        resolve({
          output,
          ending: timedOut
            ? { kind: 'timeout' }
            : (ending ?? { kind: 'exit', code: 0 }),
          errors,
          dropped,
        });
      };
      let child: ChildProcess | null = null;
      const timer = setTimeout(() => {
        timedOut = true;
        if (child) killGroup(child);
      }, this.deps.timeoutMs ?? SCRIPT_TIMEOUT_MS);
      // Everything was stopped while it was being checked: it never starts.
      if (stops !== this.stops) {
        this.starting.delete(script.id);
        ending = { kind: 'signal', signal: 'SIGKILL' };
        finish();
        return;
      }
      try {
        child = spawn(script.file, args, {
          cwd: folder,
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            PATH: SCRIPT_PATH,
            HOME: homedir(),
            LANG: process.env.LANG || 'en_US.UTF-8',
          },
        });
      } catch (error) {
        this.starting.delete(script.id);
        ending = { kind: 'spawn', code: codeOf(error) };
        finish();
        return;
      }
      this.running.set(script.id, child);
      this.starting.delete(script.id);
      child.stdout?.on('data', (chunk: Buffer) => take(chunk, 'out'));
      child.stderr?.on('data', (chunk: Buffer) => take(chunk, 'err'));
      child.on('error', (error) => {
        ending = { kind: 'spawn', code: codeOf(error) };
        finish();
      });
      child.on('exit', (code, signal) => {
        ending =
          signal !== null
            ? { kind: 'signal', signal }
            : { kind: 'exit', code: code ?? 0 };
        // Whatever it wrote last is still on its way; and something it left
        // behind may hold its output open, which isn't waited for.
        setTimeout(finish, DRAIN_MS).unref?.();
      });
      child.on('close', finish);
    });
  }

  /** What went wrong, in plain words, with the last line of its errors;
   *  null if nothing did. */
  private whatWentWrong(
    script: Script,
    ending: Ending,
    errors: string,
  ): string | null {
    const { title } = script.meta;
    const said = lastLine(errors, 160);
    const tail = said ? `: ${said}` : '';
    switch (ending.kind) {
      case 'exit':
        return ending.code === 0
          ? null
          : `${title} failed (exit code ${ending.code})${tail}`;
      case 'signal':
        return `${title} was stopped (${ending.signal})${tail}`;
      case 'timeout':
        return `${title} took over ${Math.round((this.deps.timeoutMs ?? SCRIPT_TIMEOUT_MS) / 1000)} seconds, so it and what it started were stopped`;
      case 'spawn':
        if (ending.code === 'ENOENT') {
          return script.interpreter
            ? `${title} can’t start: the program its first line names, ${script.interpreter}, isn’t there`
            : `${title} isn’t there any more`;
        }
        if (ending.code === 'EACCES') {
          return `${title} can’t start: it, or the program its first line names, isn’t allowed to run`;
        }
        if (ending.code === 'ENOEXEC') {
          return `${title} can’t start: its first line should name the program to run it with, such as #!/bin/sh`;
        }
        return `${title} can’t start (${ending.code})`;
    }
  }

  /** Stops everything running, and what each started: on quit, and when
   *  script commands are turned off. */
  killAll(): void {
    this.stops += 1;
    this.dropWaits();
    for (const child of this.running.values()) killGroup(child);
  }

  /** Whether one is running: for tests. */
  isRunning(): boolean {
    return this.running.size > 0;
  }

  /** Once a reading under way is done: for tests. */
  async idle(): Promise<void> {
    await this.scanning;
  }
}

/** Kills a script's process group: it, and what it started. With `self`,
 *  the script too if its group is somehow gone. */
function killGroup(child: ChildProcess, self = true): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group is gone: nothing of it is left but, perhaps, the script.
    if (self && child.exitCode === null) stopChild(child, 'SIGKILL');
  }
}

const codeOf = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error
    ? String((error as { code: unknown }).code).slice(0, 20)
    : 'unknown';

/** What a run that ended returns, for the hotkey's own tests. */
export type ScriptRunDone = RunDone;
