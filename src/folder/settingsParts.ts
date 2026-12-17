// SPDX-License-Identifier: GPL-3.0-or-later
// Settings, aliases and ranking in the Offlane folder: the four parts that
// are one file each at the top of `support` (settings that go everywhere,
// aliases and the like, learnt ranking, and this Mac's own settings), as
// they join the mechanism that keeps the folder in step (./inStep.ts), and
// through it the folder's one owner (./saver.ts), which writes every file.
// Nothing here writes to the folder.
//
// Each part is made from the working copy's own stores, which stay the one
// owner of what they keep: the app's settings, launcher.json, the tools'
// settings and the tweaks. A change in one of them is passed on to the
// parts made from it, and the owner writes each part's file only if what it
// holds changed. What is taken in from the folder goes back through the
// same stores, checked by them, and put into effect as Settings would; it
// can never turn the launcher on or off, choose a folder, or have macOS ask
// for a permission (shared/folder/settingsParts.ts).
//
// A folder that was in use already, opened here as the person chose, may
// also have a part taken in in place of this Mac's, or joined with it
// (aliases, pins and ranking, the folder's first where both name the
// same), and this Mac may be set up like the one that used the folder:
// that Mac's own settings are then taken in too, but its displays, which
// aren't this Mac's (./saver.ts, shared/folder/opening.ts).
//
// Otherwise, a part is taken back from the folder only where its store was
// there at start but couldn't be used, set aside as damaged or left as a
// newer Offlane's: the store then runs on what it starts with, and its
// empty part must never be written over the folder's. That is noted on this Mac until
// the part is taken in, the person changes it here, or the folder is
// found to hold no file of it, so a stop before then can't lose it. A
// change made by use alone (ranking, the settings a tool was last run
// with) never ends the wait: what use added meanwhile is merged with what
// the folder holds as it is taken in. A store that isn't there at all is
// new, and is saved.
//
// No Electron import: the stores are passed in, so tests run under Node.
import type { Settings } from '../../shared/types';
import type { Fields } from '../../shared/folder/envelope';
import { isFields } from '../../shared/folder/envelope';
import { sameValue } from '../../shared/folder/forms';
import { readHomeLayout } from '../../shared/folder/homeLayout';
import {
  appNames,
  appToTakeIn,
  CHANGED_BY_USE,
  type ChangedAt,
  type Found,
  fingerprint,
  joinSettings,
  launcherNames,
  launcherToTakeIn,
  PART_SOURCES,
  partsNoteFile,
  proxyWithoutPassword,
  readPartsNote,
  type SettingsPart,
  type Source,
  splitSettings,
  type Waiting,
  waitingName,
  waitsForFolder,
} from '../../shared/folder/settingsParts';
import { SAVED_BY_KINDS } from '../../shared/folder/settingParts';
import {
  type BackupPart,
  type LauncherParts,
  mergeLauncher,
} from '../../shared/launcher/backup';
import type { LauncherSettings } from '../../shared/launcher/types';
import type { LauncherStore } from '../launcher/store';
import { readLauncherData } from '../launcher/store';
import { mergeSettings } from '../storage/settings';
import type { SettingsStore } from '../storage/settings';
import type { ToolSettings } from '../storage/tool-settings';
import type { Tweaks } from '../tweaks';
import type { FolderInStep, ListedFile } from './inStep';
import { readNote, removeNote, writeNote } from './noteFile';
import type { FolderSaver, TakeInHow, WorkingItem } from './saver';

/** This Mac's note on the parts, in the notes folder: those waiting to be
 *  taken back, and when each last changed. */
export const PARTS_NOTE_FILE = 'settings-parts.json';
const MAX_NOTE_BYTES = 64 * 1024;

/** The stores the parts are made from. */
export interface SettingsSources {
  app: Pick<SettingsStore, 'get' | 'update' | 'found' | 'watch'>;
  launcher: Pick<
    LauncherStore,
    | 'getSettings'
    | 'bindings'
    | 'pins'
    | 'hidden'
    | 'quicklinks'
    | 'snapshot'
    | 'displays'
    | 'idleCloser'
    | 'sound'
    | 'takeIn'
    | 'saveDisplays'
    | 'found'
    | 'watch'
  >;
  tools: Pick<ToolSettings, 'all' | 'checked' | 'takeIn' | 'found' | 'watch'>;
  tweaks: Pick<Tweaks, 'saved' | 'checked' | 'takeIn' | 'found' | 'watch'>;
}

/** Home's layout, which the app passes on: this Mac's own
 *  (../storage/home-layout.ts). */
export interface HomeLayout {
  /** As the app last passed it on; null where it hasn't. */
  read(): unknown;
  /** Takes it back, for the app to use; on this Mac only. Throws if it
   *  isn't a layout. */
  takeIn(layout: Fields): void;
  /** Calls `listener` each time the app passes it on again. */
  watch(listener: () => void): () => void;
}

export interface SettingsPartsDeps extends SettingsSources {
  /** The folder's one owner, only read: how it stands after it compared a
   *  part, so a part waiting for a file the folder doesn't hold waits no
   *  more. */
  folder: Pick<FolderSaver, 'status' | 'idle'>;
  /** The core's notes folder on this Mac, as the folder's owner's. */
  notes: string;
  /** This Mac's id (./thisMac.ts). */
  macId: () => Promise<string>;
  /** Changes one of the launcher's settings as Settings does, checked and
   *  put into effect; throws if this Mac can't have that value. */
  setLauncherSetting: (name: string, value: unknown) => Promise<void>;
  home?: HomeLayout;
  /** Something of `part` was taken in, and is in place: hotkeys are held
   *  again, and open lists and the menu bar follow. Must not throw. */
  shown?: (part: SettingsPart) => void;
  now?: () => number;
  log?: (line: string) => void;
}

/** What joining gives back. */
export interface SettingsParts {
  /** Stops passing changes on, as Offlane quits. */
  stop(): void;
  /** Settles once the note of parts waiting is as it should be. */
  idle(): Promise<void>;
}

/** Settings an item kind's own files save, such as Speak to Type's words:
 *  these parts leave them out, so no setting is saved by two parts, each
 *  taking the other's older value back in turn. */
const SAVED_ELSEWHERE = new Set<string>(Object.values(SAVED_BY_KINDS).flat());
const own = (section: 'app' | 'launcher', names: string[]): string[] =>
  names.filter((name) => !SAVED_ELSEWHERE.has(`${section}.${name}`));

const APP_MOVES = own('app', appNames('moves'));
const APP_THIS_MAC = own('app', appNames('this-mac'));
const LAUNCHER_MOVES = own('launcher', launcherNames('moves'));
const LAUNCHER_THIS_MAC = own('launcher', launcherNames('this-mac'));

/** The settings these parts save, by section, as `settings.json` and
 *  `this-mac.json` name them: so a test can tell that none is also saved
 *  by an item kind. */
export const SAVED_SETTINGS: Readonly<
  Record<'app' | 'launcher', readonly string[]>
> = {
  app: [...APP_MOVES, ...APP_THIS_MAC],
  launcher: [...LAUNCHER_MOVES, ...LAUNCHER_THIS_MAC],
};

/** The parts in the order they join: aliases and pins after the things they
 *  point at, ranking after them, as the in-step mechanism asks. */
const ORDER: readonly SettingsPart[] = [
  'settings',
  'shortcuts',
  'learnt',
  'thisMac',
];

const pick = (
  from: Readonly<Record<string, unknown>>,
  names: readonly string[],
): Record<string, unknown> =>
  Object.fromEntries(names.map((name) => [name, structuredClone(from[name])]));

/**
 * Joins the four parts to the folder through the in-step mechanism, after
 * every kind has joined. Each store's changes are passed on from now.
 */
export function joinSettingsParts(
  inStep: Pick<FolderInStep, 'join' | 'fileChanged'>,
  deps: SettingsPartsDeps,
): SettingsParts {
  const parts = new SettingsFiles(deps, (part) => {
    inStep.fileChanged(part).catch(() => {});
  });
  for (const part of ORDER) inStep.join(parts.part(part));
  return { stop: () => parts.stop(), idle: () => parts.idle() };
}

/** The four parts over their stores, with the note of parts waiting. */
export class SettingsFiles {
  readonly #deps: SettingsPartsDeps;
  readonly #changed: (part: SettingsPart) => void;
  readonly #log: (line: string) => void;
  /** Parts waiting to be taken back, by part and source. */
  readonly #waiting = new Set<Waiting>();
  /** What each waiting part held of its source when it began to wait, so a
   *  change by the person can be told from one made by use. */
  readonly #baseline = new Map<Waiting, string>();
  /** Each part's file as it was last passed on, for those that are small. */
  readonly #last = new Map<SettingsPart, string>();
  /** When each part last changed, by what it held then. */
  readonly #changedAt = new Map<SettingsPart, ChangedAt>();
  /** Parts taken in and not yet in place. */
  readonly #toShow = new Set<SettingsPart>();
  /** A look at what the owner found, once it is idle, under way. */
  #looking: Promise<void> | null = null;
  /** Asked for again while looking: the owner is looked at once more. */
  #lookAgain = false;
  readonly #stops: (() => void)[] = [];
  #noteRead: Promise<void>;
  #notes: Promise<void> = Promise.resolve();
  #stopped = false;

  constructor(deps: SettingsPartsDeps, changed: (part: SettingsPart) => void) {
    this.#deps = deps;
    this.#changed = changed;
    this.#log = (line) => {
      try {
        deps.log?.(line);
      } catch {
        // A log that fails is never the folder's problem.
      }
    };
    // How each store was found at start, read now, before anything here
    // could have written it again.
    const found: Record<Source, Found> = {
      app: this.#found(() => deps.app.found()),
      launcher: this.#found(() => deps.launcher.found()),
      tools: this.#found(() => deps.tools.found()),
      tweaks: this.#found(() => deps.tweaks.found()),
    };
    const atStart = new Set<Waiting>();
    for (const part of ORDER) {
      for (const source of PART_SOURCES[part]) {
        if (waitsForFolder(found[source])) {
          atStart.add(waitingName(part, source));
        }
      }
    }
    // Every part's baseline is taken now, as a note from an earlier run
    // may name parts whose store was read whole this time.
    for (const part of ORDER) {
      for (const source of PART_SOURCES[part]) {
        this.#baseline.set(
          waitingName(part, source),
          this.#slice(part, source),
        );
      }
    }
    this.#noteRead = this.#readNote(atStart);
    for (const source of ['app', 'launcher', 'tools', 'tweaks'] as const) {
      this.#stops.push(deps[source].watch(() => this.#sourceChanged(source)));
    }
    if (deps.home) {
      this.#stops.push(deps.home.watch(() => this.#pass('thisMac', true)));
    }
  }

  stop(): void {
    this.#stopped = true;
    for (const stop of this.#stops.splice(0)) stop();
  }

  async idle(): Promise<void> {
    await this.#noteRead;
    await this.#looking;
    await this.#notes;
  }

  /** Whether `part` waits to be taken back, from any of its sources. */
  async waiting(part: SettingsPart): Promise<boolean> {
    await this.#noteRead;
    return PART_SOURCES[part].some((source) =>
      this.#waiting.has(waitingName(part, source)),
    );
  }

  /** One part, as it joins. */
  part(part: SettingsPart): ListedFile {
    const read = async (): Promise<WorkingItem | null> => {
      if (await this.waiting(part)) {
        // Asked for while it waits: the owner may be comparing it, so what
        // it found is looked at once it is idle.
        this.#lookAfterComparing();
        return null;
      }
      const value = await this.#value(part);
      return { value, changed: this.#changedOf(part, value) };
    };
    return {
      file: part,
      read,
      check: (value) => this.#check(part, value),
      takeIn: (value, _changed, how) => this.#takeIn(part, value, how),
      search: {
        prepare: async () => () => {
          if (!this.#toShow.delete(part)) return;
          try {
            this.#deps.shown?.(part);
          } catch {
            // What shows it is its own problem, never the folder's.
          }
        },
      },
    };
  }

  // ---- A part the folder holds no file of

  /**
   * Once the owner is idle, ends the wait of each part it says it compared
   * with no file of it in the folder, and wrote none: there is nothing to
   * take back, and a part waiting for ever would hold back its file. Only
   * the owner's own answer counts. A part it didn't compare, as Offlane
   * quit or the folder was let go of part way, or one read only for a
   * snapshot, keeps waiting, and the note on this Mac keeps it.
   */
  #lookAfterComparing(): void {
    if (this.#stopped) return;
    if (this.#looking) {
      this.#lookAgain = true;
      return;
    }
    const look = async () => {
      do {
        this.#lookAgain = false;
        await this.#deps.folder.idle();
        if (this.#stopped) return;
        this.#endMissing(this.#deps.folder.status().missingIn);
      } while (this.#lookAgain);
    };
    this.#looking = look()
      .catch(() => {})
      .finally(() => {
        this.#looking = null;
      });
  }

  /** Ends the wait of each part in `missing` that waits. */
  #endMissing(missing: readonly string[]): void {
    let ended = false;
    for (const part of ORDER) {
      if (!missing.includes(part)) continue;
      let was = false;
      for (const source of PART_SOURCES[part]) {
        if (this.#waiting.delete(waitingName(part, source))) was = true;
      }
      if (!was) continue;
      ended = true;
      this.#pass(part, true);
    }
    if (ended) this.#saveNote();
  }

  // ---- What each part holds

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  /** When `part` last changed: the time noted with what it held, while it
   *  holds the same, or now, noted. What it held is told by its
   *  fingerprint, only ever compared. */
  #changedOf(part: SettingsPart, value: Fields): number {
    const print = fingerprint(canonical(value));
    const noted = this.#changedAt.get(part);
    if (noted?.fingerprint === print) return noted.at;
    const at = Math.max(this.#now(), (noted?.at ?? 0) + 1);
    this.#changedAt.set(part, { fingerprint: print, at });
    this.#saveNote();
    return at;
  }

  #found(read: () => Found): Found {
    try {
      return read();
    } catch {
      return 'missing';
    }
  }

  async #value(part: SettingsPart): Promise<Fields> {
    switch (part) {
      case 'settings':
        return joinSettings({
          app: this.#section('settings', 'app'),
          launcher: this.#section('settings', 'launcher'),
          tools: this.#section('settings', 'tools'),
          tweaks: this.#section('settings', 'tweaks'),
        });
      case 'shortcuts':
        return this.#section('shortcuts', 'launcher');
      case 'learnt':
        return this.#section('learnt', 'launcher');
      case 'thisMac': {
        const { displays, idleCloser, sound, ...settings } = this.#section(
          'thisMac',
          'launcher',
        );
        const home = this.#home();
        return {
          mac: await this.#deps.macId(),
          ...joinSettings({
            app: this.#section('thisMac', 'app'),
            launcher: settings,
          }),
          displays,
          idleCloser,
          sound,
          ...(home && { home }),
        };
      }
    }
  }

  /** What one part holds of one source, as it is now. */
  #section(part: SettingsPart, source: Source): Record<string, unknown> {
    const { app, launcher, tools, tweaks } = this.#deps;
    switch (`${part}.${source}`) {
      case 'settings.app':
        return pick(app.get() as unknown as Record<string, unknown>, APP_MOVES);
      case 'settings.launcher':
        return pick(
          launcher.getSettings() as unknown as Record<string, unknown>,
          LAUNCHER_MOVES,
        );
      case 'settings.tools':
        return structuredClone(tools.all());
      case 'settings.tweaks':
        return structuredClone(tweaks.saved());
      case 'shortcuts.launcher':
        return structuredClone({
          bindings: launcher.bindings(),
          pins: launcher.pins(),
          hidden: launcher.hidden(),
        });
      case 'learnt.launcher': {
        const { frecency, affinity, kindAffinity, calcHistory } =
          launcher.snapshot();
        return { frecency, affinity, kindAffinity, calcHistory };
      }
      case 'thisMac.app': {
        const settings = pick(
          app.get() as unknown as Record<string, unknown>,
          APP_THIS_MAC,
        );
        // Its password stays in this Mac's settings only.
        if ('proxy' in settings) {
          settings.proxy = proxyWithoutPassword(settings.proxy);
        }
        return settings;
      }
      case 'thisMac.launcher': {
        const displays = structuredClone(launcher.displays());
        const idleCloser = structuredClone(launcher.idleCloser());
        const sound = structuredClone(launcher.sound());
        return {
          ...pick(
            launcher.getSettings() as unknown as Record<string, unknown>,
            LAUNCHER_THIS_MAC,
          ),
          displays,
          idleCloser,
          sound,
        };
      }
      default:
        return {};
    }
  }

  /** Home's layout as the app passed it on, checked as it is kept. */
  #home(): Fields | null {
    let layout: unknown;
    try {
      layout = this.#deps.home?.read();
    } catch {
      return null;
    }
    return readHomeLayout(layout) as unknown as Fields | null;
  }

  #slice(part: SettingsPart, source: Source): string {
    try {
      return JSON.stringify(this.#section(part, source));
    } catch {
      return '';
    }
  }

  // ---- Changes in the stores

  #sourceChanged(source: Source): void {
    if (this.#stopped) return;
    let unwaited = false;
    for (const part of ORDER) {
      const name = waitingName(part, source);
      if (!this.#baseline.has(name)) continue;
      // Use alone never ends a wait: what it added is merged as the part
      // is taken in.
      if (CHANGED_BY_USE.has(name)) continue;
      // Changed here since it began to wait: the person's change is what
      // the part holds now, and it is no longer taken back.
      if (
        this.#waiting.has(name) &&
        this.#slice(part, source) !== this.#baseline.get(name)
      ) {
        this.#waiting.delete(name);
        unwaited = true;
      }
    }
    if (unwaited) this.#saveNote();
    for (const part of ORDER) {
      if ((PART_SOURCES[part] as readonly Source[]).includes(source)) {
        // Ranking changes with nearly every use, so it is passed on each
        // time and the owner paces it; the others only when they changed.
        this.#pass(part, part === 'learnt');
      }
    }
  }

  /** Passes a change of `part` on, if what it holds changed. */
  #pass(part: SettingsPart, always: boolean): void {
    if (this.#stopped) return;
    if (!always) {
      const sources = PART_SOURCES[part] as readonly Source[];
      const now =
        sources.map((source) => this.#slice(part, source)).join('\n') +
        JSON.stringify(part === 'thisMac' ? this.#home() : null);
      if (this.#last.get(part) === now) return;
      this.#last.set(part, now);
    }
    this.#changed(part);
  }

  // ---- Reading a part's file back

  /**
   * What a part makes of its file's value: each setting it knows, checked
   * by its store, with what is shown for it. One whose value can't be used
   * here is shown as it is here, and so kept in the file as it was until
   * it is changed here. A name this Offlane doesn't know is left out, and
   * kept in the file as it was.
   */
  #check(part: SettingsPart, value: Readonly<Fields>): Fields | null {
    switch (part) {
      case 'settings':
        return this.#checkSettings(value);
      case 'shortcuts':
        return this.#checkLauncher(value, ['bindings', 'pins', 'hidden']);
      case 'learnt':
        return this.#checkLauncher(value, [
          'frecency',
          'affinity',
          'kindAffinity',
          'calcHistory',
        ]);
      case 'thisMac':
        return this.#checkThisMac(value);
    }
  }

  #checkSettings(value: Readonly<Fields>): Fields {
    const split = splitSettings(value);
    return joinSettings({
      app: this.#checkApp(split.app, APP_MOVES),
      launcher: this.#checkLauncherSettings(split.launcher, LAUNCHER_MOVES),
      tools: Object.fromEntries(
        Object.entries(split.tools).flatMap(([toolId, values]) => {
          const kept = this.#deps.tools.checked(toolId, values);
          return Object.keys(kept).length > 0 ? [[toolId, kept]] : [];
        }),
      ),
      tweaks: Object.fromEntries(
        Object.entries(split.tweaks).flatMap(([id, entry]) => {
          const kept = this.#deps.tweaks.checked(id, entry);
          return kept ? [[id, kept]] : [];
        }),
      ),
    });
  }

  /** The app's settings named `names` in `read`, each as the store would
   *  keep it, or as it is here where it can't be kept as it is. */
  #checkApp(
    read: Readonly<Record<string, unknown>>,
    names: readonly string[],
  ): Record<string, unknown> {
    const here = this.#deps.app.get();
    const out: Record<string, unknown> = {};
    for (const name of names) {
      if (!Object.hasOwn(read, name)) continue;
      const given = read[name];
      let kept: unknown;
      try {
        kept = mergeSettings(here, { [name]: given } as Partial<Settings>)[
          name as keyof Settings
        ];
      } catch {
        kept = undefined;
      }
      out[name] = sameValue(kept, given) ? given : here[name as keyof Settings];
    }
    return out;
  }

  /** The same for the launcher's settings, as launcher.json would keep
   *  them, with the defaults of those it doesn't keep. */
  #checkLauncherSettings(
    read: Readonly<Record<string, unknown>>,
    names: readonly string[],
  ): Record<string, unknown> {
    const { launcher } = this.#deps;
    const here = launcher.getSettings();
    const out: Record<string, unknown> = {};
    for (const name of names) {
      if (!Object.hasOwn(read, name)) continue;
      const given = read[name];
      const kept = readLauncherData({ v: 1, settings: { [name]: given } })
        .settings as Partial<LauncherSettings>;
      const shown = launcher.getSettings(kept)[name as keyof LauncherSettings];
      out[name] = sameValue(shown, given)
        ? given
        : here[name as keyof LauncherSettings];
    }
    return out;
  }

  /** What launcher.json would keep of `keys` in a part's value. */
  #checkLauncher(value: Readonly<Fields>, keys: readonly string[]): Fields {
    const given = Object.fromEntries(
      keys
        .filter((key) => Object.hasOwn(value, key))
        .map((key) => [key, value[key]]),
    );
    const read = readLauncherData({
      ...given,
      quicklinks: this.#deps.launcher.quicklinks(),
      v: 1,
    }) as unknown as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(given).map((key) => [key, structuredClone(read[key])]),
    );
  }

  #checkThisMac(value: Readonly<Fields>): Fields | null {
    // A file that doesn't say which Mac it is of can't be used.
    if (typeof value.mac !== 'string' || value.mac.length > 64) return null;
    const split = splitSettings(value);
    const out: Fields = {
      mac: value.mac,
      ...joinSettings({
        app: this.#checkApp(split.app, APP_THIS_MAC),
        launcher: this.#checkLauncherSettings(
          split.launcher,
          LAUNCHER_THIS_MAC,
        ),
      }),
      ...this.#checkLauncher(value, ['displays', 'idleCloser', 'sound']),
    };
    // A layout this Offlane can't read is left out, and kept in the file
    // as it was.
    const home = readHomeLayout(value.home);
    if (home) out.home = home as unknown as Fields;
    return out;
  }

  // ---- Taking a part in

  async #takeIn(
    part: SettingsPart,
    value: Fields,
    how?: TakeInHow,
  ): Promise<void> {
    await this.#noteRead;
    // Chosen as a folder in use already was opened: taken in whether or
    // not anything here waits for it.
    const chosen =
      how?.replace === true || how?.join === true || how?.otherMac === true;
    const sources = (PART_SOURCES[part] as readonly Source[]).filter(
      (source) => chosen || this.#waiting.has(waitingName(part, source)),
    );
    if (sources.length === 0) {
      // The person changed it here after it was read, while a snapshot was
      // made: what is here now is what the part holds, and it is saved,
      // never written over by the folder's.
      this.#last.delete(part);
      this.#pass(part, true);
      return;
    }
    let refused = 0;
    switch (part) {
      case 'settings':
        refused = await this.#takeInSettings(value, sources);
        break;
      case 'shortcuts': {
        const { bindings, pins, hidden } = (
          how?.join ? this.#joined(value, 'pins') : value
        ) as Record<string, never>;
        this.#deps.launcher.takeIn({ bindings, pins, hidden });
        break;
      }
      case 'learnt': {
        const { frecency, affinity, kindAffinity, calcHistory } = (
          how?.join ? this.#joined(value, 'learning') : value
        ) as Record<string, never>;
        this.#deps.launcher.takeIn({
          frecency,
          affinity,
          kindAffinity,
          calcHistory,
        });
        break;
      }
      case 'thisMac':
        refused = await this.#takeInThisMac(
          value,
          sources,
          how?.otherMac === true,
        );
        break;
    }
    if (refused > 0) {
      this.#log(
        `${refused} setting${refused === 1 ? '' : 's'} from the Offlane folder couldn’t be used on this Mac.`,
      );
    }
    for (const source of PART_SOURCES[part]) {
      this.#waiting.delete(waitingName(part, source));
    }
    this.#saveNote();
    this.#toShow.add(part);
    // What wasn't taken in is as it is here, which the file is then made
    // to hold.
    this.#last.delete(part);
    this.#pass(part, true);
  }

  async #takeInSettings(
    value: Readonly<Fields>,
    sources: readonly Source[],
  ): Promise<number> {
    const split = splitSettings(value);
    let refused = 0;
    if (sources.includes('app')) {
      refused += this.#takeInApp(split.app, APP_MOVES);
    }
    if (sources.includes('launcher')) {
      refused += await this.#takeInLauncher(split.launcher, LAUNCHER_MOVES);
    }
    if (sources.includes('tools')) this.#deps.tools.takeIn(split.tools);
    if (sources.includes('tweaks'))
      await this.#deps.tweaks.takeIn(split.tweaks);
    return refused;
  }

  /**
   * A part's file joined with what launcher.json holds here, as backups
   * join them: aliases and hotkeys, pins and hidden items (`pins`), or
   * ranking and calculator history (`learning`). The folder's come first
   * where both name the same, as it is what the person chose to open.
   */
  #joined(value: Readonly<Fields>, of: 'pins' | 'learning'): Fields {
    const here = this.#deps.launcher.snapshot() as unknown as LauncherParts;
    const theirs = readLauncherData({
      ...value,
      quicklinks: this.#deps.launcher.quicklinks(),
      v: 1,
    }) as unknown as LauncherParts;
    const parts = new Set<BackupPart>(
      of === 'pins' ? ['bindings', 'pins'] : ['learning'],
    );
    const merged = mergeLauncher(here, theirs, 'replace', parts);
    return of === 'pins'
      ? {
          bindings: merged.bindings as unknown as Fields,
          pins: merged.pins as unknown as Fields,
          hidden: merged.hidden as unknown as Fields,
        }
      : {
          frecency: merged.frecency as unknown as Fields,
          affinity: merged.affinity as unknown as Fields,
          kindAffinity: merged.kindAffinity as unknown as Fields,
          calcHistory: merged.calcHistory as unknown as Fields[],
        };
  }

  async #takeInThisMac(
    value: Readonly<Fields>,
    sources: readonly Source[],
    otherMac = false,
  ): Promise<number> {
    // Another Mac's own settings are used only when the person sets this
    // Mac up like that one, never by themselves.
    const mine = value.mac === (await this.#deps.macId());
    if (!mine && !otherMac) return 0;
    const split = splitSettings(value);
    let refused = 0;
    if (sources.includes('app')) {
      refused += this.#takeInApp(split.app, APP_THIS_MAC);
    }
    if (sources.includes('launcher')) {
      refused += await this.#takeInLauncher(split.launcher, LAUNCHER_THIS_MAC);
      // The displays' arrangement is put back; Idle App Closer and sound
      // are not, as they would quit apps or mute microphones by themselves.
      // Another Mac's displays aren't this Mac's, so theirs is left out.
      if (mine && Array.isArray(value.displays)) {
        this.#deps.launcher.saveDisplays(value.displays as never);
      }
      const home = readHomeLayout(value.home);
      if (home && this.#deps.home) {
        try {
          this.#deps.home.takeIn(home as unknown as Fields);
        } catch {
          refused += 1;
        }
      }
    }
    return refused;
  }

  #takeInApp(
    read: Readonly<Record<string, unknown>>,
    names: readonly string[],
  ): number {
    const here = this.#deps.app.get() as unknown as Record<string, unknown>;
    let refused = 0;
    for (const [name, given] of Object.entries(appToTakeIn(read))) {
      if (!names.includes(name) || sameValue(here[name], given)) continue;
      try {
        this.#deps.app.update({ [name]: given } as Partial<Settings>);
      } catch {
        refused += 1;
      }
    }
    return refused;
  }

  async #takeInLauncher(
    read: Readonly<Record<string, unknown>>,
    names: readonly string[],
  ): Promise<number> {
    const here = this.#deps.launcher.getSettings() as unknown as Record<
      string,
      unknown
    >;
    let refused = 0;
    for (const [name, given] of Object.entries(launcherToTakeIn(read))) {
      if (!names.includes(name) || sameValue(here[name], given)) continue;
      // Each alone: one this Mac can't have doesn't stop the rest.
      try {
        await this.#deps.setLauncherSetting(name, given);
      } catch {
        refused += 1;
      }
    }
    return refused;
  }

  // ---- The note of parts waiting, on this Mac

  async #readNote(atStart: ReadonlySet<Waiting>): Promise<void> {
    const text = await readNote(
      this.#deps.notes,
      PARTS_NOTE_FILE,
      MAX_NOTE_BYTES,
    ).catch(() => null);
    let raw: unknown = null;
    if (text !== null) {
      try {
        raw = JSON.parse(text);
      } catch {
        this.#log('The note on settings in the Offlane folder isn’t whole.');
      }
    }
    const { waiting, changed } = readPartsNote(raw);
    for (const name of [...waiting, ...atStart]) this.#waiting.add(name);
    // A part read before the note is kept as read then.
    for (const [part, at] of changed) {
      if (!this.#changedAt.has(part)) this.#changedAt.set(part, at);
    }
    if (this.#waiting.size !== waiting.size) this.#saveNote();
  }

  /** Writes the note as it is now, after any write of it under way. One
   *  that can't be written is said, and written at the next change. */
  #saveNote(): void {
    const write = async () => {
      await this.#noteRead;
      if (this.#waiting.size === 0 && this.#changedAt.size === 0) {
        await removeNote(this.#deps.notes, PARTS_NOTE_FILE);
        return;
      }
      await writeNote(
        this.#deps.notes,
        PARTS_NOTE_FILE,
        JSON.stringify(partsNoteFile(this.#waiting, this.#changedAt)),
      );
    };
    this.#notes = this.#notes.then(write).catch(() => {
      this.#log(
        'The note on settings in the Offlane folder couldn’t be saved.',
      );
    });
  }
}

/** A value as JSON with every object's keys in order, so the same value
 *  read back from a store in another order is the same. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, each: unknown) =>
    isFields(each)
      ? Object.fromEntries(
          Object.keys(each)
            .sort()
            .map((key) => [key, each[key]]),
        )
      : each,
  );
}
