// SPDX-License-Identifier: GPL-3.0-or-later
// Opening, closing and switching projects. Open starts the project's apps
// that don't run yet, opens its files and links, waits for the windows and
// puts them in place, as Restore Shelved Session does (placeWindows.ts).
// What runs already is used as it is. Close puts away only the apps that
// opening the project started, asking each to quit as ⌘Q does: an app with
// unsaved changes asks the person, and nothing is ever forced. Switch
// closes the open project, then opens another.
//
// The one owner of what each open project started; that is kept in memory
// only, so after the core restarts, closing a project puts nothing away.
// Everything that starts, opens or quits is passed in, with no default, so
// a test can never reach a real app. No Electron import.
import { readRunning } from '../../shared/launcher/idleCloser';
import { windowsSettled } from '../../shared/launcher/shelf';
import { missingLines, offDisplay } from '../../shared/projects/read';
import {
  appsToStart,
  closedLine,
  openedLine,
  startedApps,
  windowsByApp,
} from '../../shared/projects/open';
import type { Project, ProjectFile } from '../../shared/projects/types';
import { readDisplays } from '../../shared/windows/layout';
import { type OpenWindow, readOpenWindows } from '../../shared/windows/saved';
import type { LauncherNative } from '../native/launcher';
import type { FileFinder } from '../launcher/fileFinder';
import { placeWindows } from '../launcher/placeWindows';
import type { ProjectStore } from './store';

/** How long a project's apps have to show their windows. */
export const OPEN_WAIT_MS = 30_000;
/** How long apps asked to quit have, before those still running are
 *  named. */
export const CLOSE_WAIT_MS = 15_000;
/** How often what runs is looked at meanwhile. */
export const LOOK_MS = 500;

export interface ProjectOpenerDeps {
  /** Reads what runs and where windows are, and moves windows. */
  native: () => Pick<
    LauncherNative,
    'runningApps' | 'appWindows' | 'screens' | 'setAppWindowFrame'
  > | null;
  /** Starts an app, by its bundle; throws if it couldn't be. */
  openApp: (path: string) => Promise<void>;
  /** Opens a file or folder, in an app by its bundle or in its own. */
  openFile: (path: string, app: string | null) => Promise<void>;
  /** Opens a web page, in a browser by its bundle or the default one. */
  openUrl: (url: string, browser: string | null) => Promise<void>;
  /** Asks an app to quit, as ⌘Q does, so it can ask to save. Never by
   *  force. */
  quitApp: (pid: number) => void;
  /** Where an installed app is, by bundle id; null if it isn't. */
  pathOf: (bundleId: string) => string | null;
  store: Pick<ProjectStore, 'get' | 'updateFiles'>;
  finder: Pick<FileFinder, 'find'>;
  /** A notification, for what ends after the panel has gone. */
  tell: (title: string, body: string) => void;
  /** Told whenever which project is open changes. */
  changed?: () => void;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

/** What opening a project did, so closing it undoes only that. */
interface Opened {
  name: string;
  /** Apps it started, by bundle id. */
  started: Set<string>;
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

export class ProjectOpener {
  private readonly opened = new Map<string, Opened>();
  /** The project opening now, and whether closing it was asked meanwhile. */
  private opening: { id: string; stop: boolean; done: Promise<void> } | null =
    null;
  private closing = false;
  /** The project opened last that is still open. */
  private current: string | null = null;

  constructor(private readonly deps: ProjectOpenerDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private wait(ms: number): Promise<void> {
    return (this.deps.wait ?? pause)(ms);
  }

  /** The project open now, by id, if any. */
  currentId(): string | null {
    return this.current;
  }

  /** Whether a project is open, by id. */
  isOpen(id: string): boolean {
    return this.opened.has(id);
  }

  /** Something under way, said plainly; null if nothing is. */
  busy(): string | null {
    if (this.opening) return 'A project is opening';
    if (this.closing) return 'A project is closing';
    return null;
  }

  private native() {
    const native = this.deps.native();
    if (!native?.runningApps) {
      throw new Error('Projects can’t be opened on this Mac');
    }
    return native;
  }

  private running(native: ReturnType<ProjectOpenerDeps['native']>) {
    try {
      return readRunning(native?.runningApps?.());
    } catch (error) {
      console.warn('[projects] The running apps couldn’t be listed:', error);
      return [];
    }
  }

  private runningIds(native: ReturnType<ProjectOpenerDeps['native']>) {
    return new Set(this.running(native).map(({ bundleId }) => bundleId));
  }

  private windows(native: ReturnType<ProjectOpenerDeps['native']>) {
    try {
      return readOpenWindows(native?.appWindows?.());
    } catch (error) {
      console.warn('[projects] The windows couldn’t be listed:', error);
      return [] as OpenWindow[];
    }
  }

  private setCurrent(id: string | null): void {
    if (this.current === id) return;
    this.current = id;
    this.deps.changed?.();
  }

  // ---- Opening

  /**
   * Opens a project: what it says once it has, or why it couldn't start.
   * Only one project opens at a time.
   */
  async open(id: string): Promise<string> {
    const busy = this.busy();
    if (busy) throw new Error(busy);
    const native = this.native();
    const project = await this.deps.store.get(id);
    let finish!: () => void;
    const done = new Promise<void>((resolve) => (finish = resolve));
    const opening = { id, stop: false, done };
    this.opening = opening;
    try {
      const line = await this.openProject(native, project, opening);
      this.deps.tell(project.name, line);
      return line;
    } finally {
      this.opening = null;
      finish();
    }
  }

  /** Finds a project's files where they are now, noting any that moved;
   *  those found, and those that weren't. */
  private async findFiles(project: Project): Promise<{
    files: ProjectFile[];
    gone: ProjectFile[];
    notes: ProjectFile | undefined;
  }> {
    const found = await Promise.all(
      project.files.map((file) => this.deps.finder.find(file)),
    );
    const files = found.flatMap((one) => one ?? []);
    const gone = project.files.filter((_, at) => found[at] === null);
    const notes = project.notes
      ? ((await this.deps.finder.find(project.notes)) ?? undefined)
      : undefined;
    const moved =
      found.some((one, at) => one && one.path !== project.files[at].path) ||
      (notes && notes.path !== project.notes?.path);
    // A file gone is kept: it may be on a disk not connected now.
    if (moved) {
      await this.deps.store
        .updateFiles(
          project.id,
          project.files.map((file, at) => found[at] ?? file),
          notes ?? project.notes,
        )
        .catch((error) =>
          console.warn('[projects] Where files went wasn’t kept:', error),
        );
    }
    return { files, gone, notes };
  }

  private async openProject(
    native: NonNullable<ReturnType<ProjectOpenerDeps['native']>>,
    project: Project,
    opening: { stop: boolean },
  ): Promise<string> {
    const before = this.runningIds(native);
    const failed: string[] = [];
    const missingApps: Project['apps'] = [];
    const summary = (stopped: boolean, slow: string[] = [], missing = 0) =>
      openedLine({
        name: project.name,
        failed,
        slow,
        missing: missingLines({
          apps: missingApps,
          files: gone,
          offDisplay: missing,
        }),
        stopped,
      });
    const record = (): Opened => {
      const started = new Set(
        startedApps(project, before, this.runningIds(native)),
      );
      const was = this.opened.get(project.id);
      for (const id of was?.started ?? []) started.add(id);
      const opened = { name: project.name, started };
      this.opened.set(project.id, opened);
      return opened;
    };
    const { files, gone, notes } = await this.findFiles(project);
    for (const app of appsToStart(project, before)) {
      if (opening.stop) break;
      const where = this.deps.pathOf(app.bundleId);
      if (!where) {
        missingApps.push(app);
        continue;
      }
      try {
        await this.deps.openApp(where);
      } catch (error) {
        console.warn(`[projects] ${app.name} couldn’t be opened:`, error);
        failed.push(app.name);
      }
    }
    // Already open in its app, a file or a page is only brought forward.
    const reopening = this.opened.has(project.id);
    for (const file of [...files, ...(notes ? [notes] : [])]) {
      if (opening.stop) break;
      const app = file.app ? this.deps.pathOf(file.app) : null;
      await this.deps.openFile(file.path, app).catch((error) => {
        console.warn('[projects] A file couldn’t be opened:', error);
        failed.push(file.path.split('/').pop() ?? 'A file');
      });
    }
    if (!reopening) {
      for (const link of project.links) {
        if (opening.stop) break;
        const browser = link.browser ? this.deps.pathOf(link.browser) : null;
        await this.deps.openUrl(link.url, browser).catch((error) => {
          console.warn('[projects] A link couldn’t be opened:', error);
          failed.push(link.title || 'A link');
        });
      }
    }
    if (opening.stop) {
      record();
      return summary(true);
    }
    const { slow, off } = await this.placeAll(native, project, opening);
    record();
    if (opening.stop) return summary(true);
    this.setCurrent(project.id);
    return summary(false, slow, off);
  }

  /** Waits for each app with windows kept to show them, then puts them in
   *  place; the apps that didn't in time, by name, and how many windows
   *  were kept on a display not connected now. */
  private async placeAll(
    native: NonNullable<ReturnType<ProjectOpenerDeps['native']>>,
    project: Project,
    opening: { stop: boolean },
  ): Promise<{ slow: string[]; off: number }> {
    const kept = windowsByApp(project);
    let off = 0;
    try {
      const displays = readDisplays(native.screens?.());
      off = project.windows.filter(({ frame }) =>
        offDisplay(frame, displays),
      ).length;
    } catch {
      off = 0;
    }
    const waiting = new Map(
      [...kept].map(([bundleId, windows]) => [
        bundleId,
        { windows, last: -1, steady: 0 },
      ]),
    );
    const until = this.now() + OPEN_WAIT_MS;
    while (waiting.size > 0 && !opening.stop) {
      const last = this.now() >= until;
      const open = this.windows(native);
      for (const [bundleId, one] of waiting) {
        const count = open.filter((w) => w.bundleId === bundleId).length;
        one.steady = count === one.last ? one.steady + 1 : 0;
        one.last = count;
        if (!windowsSettled(count, one.windows.length, one.steady)) continue;
        placeWindows(native, bundleId, one.windows, open);
        waiting.delete(bundleId);
      }
      if (last || waiting.size === 0) break;
      await this.wait(LOOK_MS);
    }
    const names = new Map(project.apps.map((app) => [app.bundleId, app.name]));
    const slow = [...waiting.keys()].map((id) => names.get(id) ?? id);
    return { slow, off };
  }

  // ---- Closing

  /**
   * Puts away what opening a project started: each such app is asked to
   * quit as ⌘Q does, so one with unsaved changes asks first. Apps that ran
   * before it opened are left as they are. Closing one still opening stops
   * it first.
   */
  async close(id: string): Promise<string> {
    if (this.opening?.id === id) {
      this.opening.stop = true;
      await this.opening.done;
    } else {
      const busy = this.busy();
      if (busy) throw new Error(busy);
    }
    const opened = this.opened.get(id);
    if (!opened) throw new Error('That project isn’t open');
    this.closing = true;
    try {
      const native = this.native();
      const apps = this.running(native).filter(({ bundleId }) =>
        opened.started.has(bundleId),
      );
      for (const { pid } of apps) {
        try {
          this.deps.quitApp(pid);
        } catch (error) {
          console.warn('[projects] An app couldn’t be asked to quit:', error);
        }
      }
      const asked = new Set(apps.map(({ bundleId }) => bundleId));
      const until = this.now() + CLOSE_WAIT_MS;
      let still = [...asked].filter((one) => this.runningIds(native).has(one));
      while (still.length > 0 && this.now() < until) {
        await this.wait(LOOK_MS);
        const now = this.runningIds(native);
        still = still.filter((one) => now.has(one));
      }
      this.opened.delete(id);
      if (this.current === id) this.setCurrent(null);
      const names = new Map(
        [...apps].map(({ bundleId, path }) => [
          bundleId,
          path
            .split('/')
            .pop()
            ?.replace(/\.app$/i, '') || bundleId,
        ]),
      );
      const line = closedLine(
        opened.name,
        asked.size,
        still.map((one) => names.get(one) ?? one),
      );
      this.deps.tell(opened.name, line);
      return line;
    } finally {
      this.closing = false;
    }
  }

  /** Closes the project open now, if it is another, then opens this one. */
  async switchTo(id: string): Promise<string> {
    const from = this.current;
    if (from && from !== id && this.opened.has(from)) await this.close(from);
    return this.open(id);
  }
}
