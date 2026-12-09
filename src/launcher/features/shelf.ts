// SPDX-License-Identifier: GPL-3.0-or-later
// Shelve Everything and Restore Shelved Session. Shelving reads every app
// that runs, where each of its windows is (Accessibility) and the tabs its
// browser has open (AppleScript), keeps that, then asks each app to quit as
// ⌘Q does, so nothing unsaved is lost. Apps with unsaved changes are asked
// about first, and a browser whose tabs couldn't be read is left open
// rather than lose them. Restoring opens the apps again, reopens the tabs
// their browsers didn't put back themselves, and puts each window back.
// The one owner of what is under way; the shelf is kept by ShelfFile. The
// rules are in shared/launcher/shelf.ts; the native part, passed in, reads
// and moves the windows. No Electron import, so unit tests load it.
import { formatWall, wallTime } from '../../../shared/launcher/clock';
import { Confirm } from '../../../shared/launcher/confirm';
import { readRunning } from '../../../shared/launcher/idleCloser';
import {
  afterQuit,
  appLine,
  browserSettled,
  FORGET_SHELF_COMMAND,
  type LeftOpen,
  namesLine,
  readTabs,
  reopenArgs,
  RESTORE_SHELF_COMMAND,
  SHELF_COMMAND,
  type ShelfCandidate,
  shelfCandidates,
  shelfOf,
  shelfTotals,
  shelvedLine,
  SHELVE_COMMAND,
  type Shelf,
  type ShelvedApp,
  type ShelvedBrowserWindow,
  tabScripts,
  tabsToOpen,
  toQuit,
  windowsSettled,
} from '../../../shared/launcher/shelf';
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import type { FormField, FormResult } from '../../../shared/launcher/views';
import {
  clampTo,
  displayOf,
  readDisplays,
  sameFrame,
} from '../../../shared/windows/layout';
import {
  matchLayout,
  type OpenWindow,
  readOpenWindows,
} from '../../../shared/windows/saved';
import type { LauncherNative } from '../../native/launcher';
import { runAppleScript, runOsascript, type RunScript } from '../applescript';
import type { ShelfFile } from '../shelfFile';
import type { Views } from '../views';

/** How long the apps asked to quit have, before those still running are
 *  listed as not having quit. */
export const QUIT_WAIT_MS = 15_000;
/** How long the apps opened again have to open their windows. */
export const RESTORE_WAIT_MS = 30_000;
/** How often what runs is looked at meanwhile. */
export const LOOK_MS = 500;
/** As long as the person may take over macOS's question, the first time a
 *  browser is asked. */
const ASK_TIMEOUT_MS = 60_000;

/** The form's fields for apps start so, before the bundle id. */
const APP_FIELD = 'app:';

const ACCESSIBILITY =
  'Shelving needs Accessibility, to see where windows are. Allow it in Settings › Launcher.';

export interface ShelfDeps {
  native: () => Pick<
    LauncherNative,
    | 'runningApps'
    | 'regularApps'
    | 'appWindows'
    | 'setAppWindowFrame'
    | 'screens'
    | 'quitApp'
    | 'editedDocument'
    | 'hideApp'
    | 'activate'
  > | null;
  /** Whether Offlane has Accessibility; has macOS ask, if `ask`. */
  trusted: (ask: boolean) => boolean;
  views: Pick<Views, 'push' | 'pushForm'>;
  /** Where the shelf is kept: only this feature changes it. */
  file: Pick<ShelfFile, 'read' | 'write' | 'remove'>;
  /** Opens an app, by its bundle; throws if it couldn't be. */
  openApp: (path: string) => Promise<void>;
  /** Where an installed app is now, by bundle id; null if not known. */
  pathOf?: (bundleId: string) => string | null;
  /** An installed app's name, by its bundle id; null if not known. */
  nameOf?: (bundleId: string) => string | null;
  hidePanel: () => Promise<void>;
  /** A notification, for what ends after the panel has gone. */
  tell: (title: string, body: string) => void;
  /** Offlane's own bundle id: it never shelves itself. */
  ownBundleId?: string;
  /** The tests' hidden mode: no app is ever quit or opened. */
  hidden: boolean;
  run?: RunScript;
  locale?: () => string;
  timeZone?: () => string;
  now?: () => number;
  /** Waits; a test's own. */
  wait?: (ms: number) => Promise<void>;
}

/** The native part, able to do all it needs. */
type Native = NonNullable<ReturnType<ShelfDeps['native']>>;

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** How a browser opened again is getting on: first its own windows come,
 *  then its tabs are reopened, then its windows are put back. */
interface Opening {
  app: ShelvedApp;
  phase: 'tabs' | 'windows';
  /** How many windows it had at the last look, and for how many looks. */
  last: number;
  steady: number;
}

export class ShelfFeature {
  /** What is under way: one at a time. */
  private busy: 'shelving' | 'restoring' | null = null;
  /** Rises as the launcher stops: what was under way stops looking. */
  private generation = 0;
  private readonly confirm: Confirm;

  constructor(private readonly deps: ShelfDeps) {
    this.confirm = new Confirm(deps.now);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private wait(ms: number): Promise<void> {
    return (this.deps.wait ?? pause)(ms);
  }

  private own(): string {
    return this.deps.ownBundleId ?? '';
  }

  /** The launcher stops: nothing under way goes on. The shelf stays. */
  stop(): void {
    this.generation += 1;
  }

  /** Whether something is under way, for the tests. */
  underWay(): 'shelving' | 'restoring' | null {
    return this.busy;
  }

  /** The native part, with Accessibility; throws, in plain words, if
   *  either is missing. Without Accessibility macOS is asked, the first
   *  time; after that only Settings can change it. */
  private ready(): Native {
    const native = this.deps.native();
    if (
      this.deps.hidden ||
      !native?.runningApps ||
      !native.regularApps ||
      !native.appWindows ||
      !native.setAppWindowFrame ||
      !native.screens ||
      !native.quitApp ||
      !native.editedDocument
    ) {
      throw new Error('Apps can’t be shelved on this Mac');
    }
    if (!this.deps.trusted(false)) {
      this.deps.trusted(true);
      throw new Error(ACCESSIBILITY);
    }
    return native;
  }

  /** The apps that run now, as macOS listed them. */
  private running(native: Native) {
    try {
      return readRunning(native.runningApps?.());
    } catch (error) {
      console.warn('[launcher] The running apps couldn’t be listed:', error);
      return [];
    }
  }

  /** The bundle ids of the apps that run now. */
  private runningIds(native: Native): Set<string> {
    return new Set(this.running(native).map(({ bundleId }) => bundleId));
  }

  /** The apps there are to shelve now. */
  private candidates(native: Native): ShelfCandidate[] {
    let regular: Set<number>;
    try {
      regular = new Set(
        (native.regularApps?.() ?? [])
          .map(({ pid }) => pid)
          .filter((pid) => Number.isSafeInteger(pid)),
      );
    } catch (error) {
      console.warn(
        '[launcher] The apps in the Dock couldn’t be listed:',
        error,
      );
      return [];
    }
    return shelfCandidates(
      this.running(native),
      regular,
      this.own(),
      (bundleId) => this.deps.nameOf?.(bundleId) ?? null,
    );
  }

  /** Whether any copy of an app has unsaved changes; null if one can't be
   *  asked. */
  private edited(native: Native, app: ShelfCandidate): boolean | null {
    let edited: boolean | null = false;
    for (const pid of app.pids) {
      let one: unknown;
      try {
        one = native.editedDocument?.(pid);
      } catch (error) {
        console.warn('[launcher] An app’s documents couldn’t be read:', error);
        one = null;
      }
      if (one === true) return true;
      if (one !== false) edited = null;
    }
    return edited;
  }

  private stillBusy(): RunDone | null {
    if (this.busy === 'shelving') return note('Shelving is under way');
    if (this.busy === 'restoring') return note('Restoring is under way');
    return null;
  }

  // ---- Shelving

  /**
   * Shelve Everything, asked for twice. Apps with unsaved changes are
   * asked about first, in a form: those ticked are asked to quit too, and
   * ask to save; the rest stay open, and are shelved as they are.
   */
  async shelve(): Promise<RunResult> {
    const id = SHELVE_COMMAND.id;
    // Before anything is awaited: a second ↵ meanwhile isn't the second.
    const second = this.confirm.again(id);
    const busy = this.stillBusy();
    if (busy) return busy;
    const native = this.ready();
    const apps = this.candidates(native);
    if (apps.length === 0) return note('There are no apps to shelve');
    if (!second) {
      this.confirm.note(id);
      const before = await this.deps.file.read().catch(() => null);
      const what = apps.length === 1 ? apps[0].name : `${apps.length} apps`;
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: before
          ? `Press ↵ again to quit ${what} and shelve them, in place of the session shelved before`
          : `Press ↵ again to quit ${what} and shelve them`,
      };
    }
    const edited = apps.filter((app) => this.edited(native, app) === true);
    if (edited.length === 0) return this.shelveNow(apps, []);
    const fields = edited.map(
      ({ bundleId, name }): FormField => ({
        id: `${APP_FIELD}${bundleId}`,
        kind: 'checkbox',
        label: name,
        value: false,
      }),
    );
    fields[0].hint =
      'These apps have unsaved changes. Ticked ones are asked to quit too, and ask you to save first. The rest stay open, and are shelved as they are.';
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: 'Apps with Unsaved Changes',
        submit: SHELVE_COMMAND.title,
        fields,
      },
      async (values): Promise<FormResult> => {
        const busy = this.stillBusy();
        if (busy) return busy;
        const left = edited
          .filter(({ bundleId }) => values[`${APP_FIELD}${bundleId}`] !== true)
          .map(({ bundleId }) => bundleId);
        return { ...(await this.shelveNow(apps, left)), pop: true };
      },
    );
  }

  /** A browser's tabs, every window's; null if they couldn't be read. */
  private async readTabs(bundleId: string) {
    const scripts = tabScripts(bundleId);
    if (!scripts) return null;
    const result = await runAppleScript(
      scripts.read,
      ASK_TIMEOUT_MS,
      this.deps.run ?? runOsascript,
    );
    if (result.kind === 'ok') return readTabs(result.output);
    if (result.kind === 'failed') {
      console.error(`[launcher] ${scripts.name}: ${result.message}`);
    }
    return null;
  }

  /**
   * Keeps what runs, then asks each app to quit. `left` are the apps with
   * unsaved changes the person chose to leave open. The panel goes, and a
   * notification says how it went once the apps have had their time.
   */
  private async shelveNow(
    apps: readonly ShelfCandidate[],
    left: readonly string[],
  ): Promise<RunDone> {
    this.busy = 'shelving';
    try {
      const native = this.ready();
      const open = new Map<string, LeftOpen>(
        left.map((bundleId) => [bundleId, 'edited']),
      );
      const tabs = new Map<string, ShelvedBrowserWindow[]>();
      for (const { bundleId } of apps) {
        if (!tabScripts(bundleId)) continue;
        const read = await this.readTabs(bundleId);
        if (read) tabs.set(bundleId, read);
        // Quitting it would lose them: it stays open.
        else if (!open.has(bundleId)) open.set(bundleId, 'tabs');
      }
      let listed: unknown = [];
      try {
        listed = native.appWindows?.();
      } catch (error) {
        console.warn('[launcher] The windows couldn’t be listed:', error);
      }
      const own = this.own();
      const shelf = shelfOf(apps, {
        windows: readOpenWindows(listed, (bundleId) => bundleId === own),
        tabs,
        open,
        at: this.now(),
      });
      // Kept before anything quits, so nothing is lost if this stops.
      await this.deps.file.write(shelf);
      await this.deps.hidePanel();
      const quitting = new Set(toQuit(shelf).map(({ bundleId }) => bundleId));
      for (const app of apps) {
        if (!quitting.has(app.bundleId)) continue;
        for (const pid of app.pids) {
          try {
            native.quitApp?.(pid, false);
          } catch (error) {
            console.warn('[launcher] An app couldn’t be asked to quit:', error);
          }
        }
      }
      this.settle(native, shelf)
        .catch((error) =>
          console.error('[launcher] Shelving didn’t finish:', error),
        )
        .finally(() => {
          this.busy = null;
        });
      return { kind: 'done', hide: true };
    } catch (error) {
      this.busy = null;
      throw error;
    }
  }

  /** Waits for the apps asked to quit; those still running then stay on
   *  the shelf as ones that didn't, and the person is told. */
  private async settle(native: Native, shelf: Shelf): Promise<void> {
    const generation = this.generation;
    const asked = toQuit(shelf);
    const until = this.now() + QUIT_WAIT_MS;
    let running = this.runningIds(native);
    while (
      asked.some(({ bundleId }) => running.has(bundleId)) &&
      this.now() < until
    ) {
      await this.wait(LOOK_MS);
      if (generation !== this.generation) return;
      running = this.runningIds(native);
    }
    const settled = afterQuit(shelf, running);
    if (settled.apps.some((app, place) => app !== shelf.apps[place])) {
      await this.deps.file.write(settled);
    }
    this.deps.tell(SHELVE_COMMAND.title, shelvedLine(settled));
  }

  // ---- Restoring

  /** Restore Shelved Session: the panel goes, and a notification says how
   *  it went once every app has opened its windows, or had its time. */
  async restore(): Promise<RunResult> {
    const busy = this.stillBusy();
    if (busy) return busy;
    const native = this.ready();
    const shelf = await this.deps.file.read();
    if (!shelf) return note('Nothing is shelved');
    this.busy = 'restoring';
    try {
      await this.deps.hidePanel();
    } catch (error) {
      this.busy = null;
      throw error;
    }
    this.restoreNow(native, shelf)
      .catch((error) => {
        console.error('[launcher] Restoring didn’t finish:', error);
        this.deps.tell(
          RESTORE_SHELF_COMMAND.title,
          'The shelved session couldn’t be restored',
        );
      })
      .finally(() => {
        this.busy = null;
      });
    return { kind: 'done', hide: true };
  }

  /** The windows open now, of the apps on the shelf. */
  private openWindows(native: Native): OpenWindow[] {
    try {
      return readOpenWindows(native.appWindows?.());
    } catch (error) {
      console.warn('[launcher] The windows couldn’t be listed:', error);
      return [];
    }
  }

  private async restoreNow(native: Native, shelf: Shelf): Promise<void> {
    const generation = this.generation;
    const running = this.runningIds(native);
    const failed: ShelvedApp[] = [];
    const opening: Opening[] = [];
    for (const app of shelf.apps) {
      if (!running.has(app.bundleId)) {
        const where = this.deps.pathOf?.(app.bundleId) ?? app.path;
        try {
          await this.deps.openApp(where);
        } catch (error) {
          console.warn(`[launcher] ${app.name} couldn’t be opened:`, error);
          failed.push(app);
          continue;
        }
      }
      opening.push({
        app,
        phase: app.tabs && app.tabs.length > 0 ? 'tabs' : 'windows',
        last: -1,
        steady: 0,
      });
    }
    const tabsLeft: string[] = [];
    const until = this.now() + RESTORE_WAIT_MS;
    while (opening.length > 0) {
      if (generation !== this.generation) return;
      const last = this.now() >= until;
      const ids = this.runningIds(native);
      const open = this.openWindows(native);
      for (const one of opening.slice()) {
        const mine = open.filter(
          ({ bundleId }) => bundleId === one.app.bundleId,
        );
        one.steady = mine.length === one.last ? one.steady + 1 : 0;
        one.last = mine.length;
        if (!ids.has(one.app.bundleId)) {
          if (!last) continue;
          failed.push(one.app);
          opening.splice(opening.indexOf(one), 1);
          continue;
        }
        if (one.phase === 'tabs') {
          if (!last && !browserSettled(one.steady)) continue;
          if (!(await this.reopenTabs(one.app))) tabsLeft.push(one.app.name);
          if (generation !== this.generation) return;
          // Its windows are counted afresh, with the tabs' among them.
          one.phase = 'windows';
          one.last = -1;
          one.steady = 0;
          if (!last) continue;
        }
        if (
          !last &&
          !windowsSettled(mine.length, one.app.windows.length, one.steady)
        ) {
          continue;
        }
        this.placeWindows(
          native,
          one.app,
          last ? this.openWindows(native) : open,
        );
        opening.splice(opening.indexOf(one), 1);
      }
      if (last || opening.length === 0) break;
      await this.wait(LOOK_MS);
    }
    if (generation !== this.generation) return;
    this.finishRestore(native, shelf, failed);
    if (failed.length === 0) await this.deps.file.remove();
    const all = shelf.apps.length;
    const parts = [
      failed.length === 0
        ? `Restored ${all === 1 ? '1 app' : `${all} apps`}`
        : `Restored ${all - failed.length} of ${all} apps`,
    ];
    if (failed.length > 0) {
      parts.push(
        `${namesLine(failed.map(({ name }) => name))} couldn’t be opened, so the shelf is kept`,
      );
    }
    if (tabsLeft.length > 0) {
      parts.push(`Tabs weren’t reopened in ${namesLine(tabsLeft)}`);
    }
    this.deps.tell(RESTORE_SHELF_COMMAND.title, parts.join('. '));
  }

  /** Reopens the tabs a browser didn't put back itself; whether it could
   *  be asked. */
  private async reopenTabs(app: ShelvedApp): Promise<boolean> {
    const scripts = tabScripts(app.bundleId);
    if (!scripts || !app.tabs) return true;
    const now = await this.readTabs(app.bundleId);
    // Unread, every tab would be opened again, twice where it had its own.
    if (!now) return false;
    const args = reopenArgs(tabsToOpen(app.tabs, now));
    if (args.length === 0) return true;
    const result = await runAppleScript(
      scripts.reopen,
      ASK_TIMEOUT_MS,
      this.deps.run ?? runOsascript,
      args,
    );
    if (result.kind === 'failed') {
      console.error(`[launcher] ${scripts.name}: ${result.message}`);
    }
    return result.kind === 'ok';
  }

  /** Puts an app's windows back where they were shelved, each a window of
   *  it found by its title, or in order; a place on no display now goes
   *  onto the nearest. */
  private placeWindows(
    native: Native,
    app: ShelvedApp,
    open: readonly OpenWindow[],
  ): void {
    let displays;
    try {
      displays = readDisplays(native.screens?.());
    } catch (error) {
      console.warn('[launcher] The displays couldn’t be read:', error);
      return;
    }
    if (displays.length === 0) return;
    const mine = open.filter(({ bundleId }) => bundleId === app.bundleId);
    const saved = app.windows.map(({ title }) => ({
      bundleId: app.bundleId,
      title,
    }));
    for (const pair of matchLayout(saved, mine)) {
      const { frame: was } = app.windows[pair.saved];
      const window = mine[pair.open];
      const display = displayOf(was, displays);
      if (!display) continue;
      const frame = clampTo(was, display.visible);
      if (sameFrame(frame, window.frame)) continue;
      try {
        native.setAppWindowFrame?.(
          window.pid,
          window.index,
          window.title,
          frame,
        );
      } catch (error) {
        console.warn('[launcher] A window couldn’t be moved:', error);
      }
    }
  }

  /** Hides again the apps that were hidden, and brings forward the one
   *  that was in front. */
  private finishRestore(
    native: Native,
    shelf: Shelf,
    failed: readonly ShelvedApp[],
  ): void {
    const running = this.running(native);
    for (const app of shelf.apps) {
      if (failed.includes(app)) continue;
      const pids = running
        .filter(({ bundleId }) => bundleId === app.bundleId)
        .map(({ pid }) => pid);
      try {
        if (app.hidden) for (const pid of pids) native.hideApp?.(pid);
        else if (app.bundleId === shelf.front && pids.length > 0) {
          native.activate(pids[0]);
        }
      } catch (error) {
        console.warn('[launcher] An app couldn’t be hidden or shown:', error);
      }
    }
  }

  // ---- What is on the shelf

  private when(at: number): string {
    const timeZone =
      this.deps.timeZone?.() ??
      Intl.DateTimeFormat().resolvedOptions().timeZone;
    return formatWall(wallTime(at, timeZone), this.deps.locale?.(), {
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  /** Shelved Session: what is on the shelf, app by app. */
  async view(): Promise<RunResult> {
    const shelf = await this.deps.file.read();
    if (!shelf) {
      return this.deps.views.push({
        type: 'detail',
        title: SHELF_COMMAND.title,
        markdown:
          'Nothing is shelved. Run **Shelve Everything** to quit every app and put it away, with its windows and tabs.',
      });
    }
    const totals = shelfTotals(shelf);
    return this.deps.views.push({
      type: 'detail',
      title: SHELF_COMMAND.title,
      markdown:
        'Run **Restore Shelved Session** to open these again, with their windows and tabs, or **Forget Shelved Session**.',
      metadata: [
        { label: 'Shelved', value: this.when(shelf.at) },
        {
          label: 'In All',
          value: `${totals.apps} ${totals.apps === 1 ? 'app' : 'apps'}, ${totals.windows} ${totals.windows === 1 ? 'window' : 'windows'}, ${totals.tabs} ${totals.tabs === 1 ? 'tab' : 'tabs'}`,
        },
        ...shelf.apps.map((app) => ({ label: app.name, value: appLine(app) })),
      ],
    });
  }

  /** Forget Shelved Session, asked for twice: nothing of it is kept. */
  async forget(): Promise<RunDone> {
    const id = FORGET_SHELF_COMMAND.id;
    const second = this.confirm.again(id);
    const busy = this.stillBusy();
    if (busy) return busy;
    // One that can't be read now can still be forgotten.
    const there = await this.deps.file.read().then(
      (shelf) => shelf !== null,
      () => true,
    );
    if (!there) return note('Nothing is shelved');
    if (!second) {
      this.confirm.note(id);
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: 'Press ↵ again to forget the shelved session',
      };
    }
    await this.deps.file.remove();
    return note('Shelved session forgotten');
  }
}
