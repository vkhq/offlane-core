// SPDX-License-Identifier: GPL-3.0-or-later
// Close Last Window Quits, when the person has turned it on in Settings ›
// Launcher: each app with a Dock icon is watched through Accessibility, and
// one whose last window closes is asked to quit a moment later, as ⌘Q
// would, so it may still ask about unsaved changes. Finder, apps that live
// in the menu bar and those the person chose are left alone.
//
// The one owner of what is watched: turned off, or without Accessibility,
// every observer is let go of and nothing is left waiting. What to watch
// and when to quit are decided in shared/launcher/lastWindow.ts. No
// Electron import, so unit tests can load it with a fake native part.
import type { ExcludedApp } from '../../../shared/launcher/clipboard';
import {
  afterWindowChange,
  LAST_WINDOW_GRACE_MS,
  lastWindowStatus,
  planWatch,
  quitsNow,
  readWindowCount,
  readWindowedApps,
  type SwitchStatus,
  watchesApp,
} from '../../../shared/launcher/lastWindow';
import type { LauncherNative } from '../../native/launcher';

type Native = Pick<
  LauncherNative,
  | 'regularApps'
  | 'watchApps'
  | 'watchWindows'
  | 'observeWindows'
  | 'unobserveWindows'
  | 'windowCount'
  | 'quitApp'
>;

export interface LastWindowDeps {
  native: () => Native | null;
  /** Whether the person has turned it on. */
  on: () => boolean;
  /** The apps the person chose to leave alone. */
  keep: () => readonly ExcludedApp[];
  /** Offlane's own bundle id: never quit. */
  ownBundleId: string;
  /** Whether Offlane has Accessibility; macOS is asked, if `ask`. */
  trusted: (ask: boolean) => boolean;
  /** Runs `then` after `ms`; the function returned cancels it. */
  wait: (then: () => void, ms: number) => () => void;
  /** The tests' hidden mode: no app is ever watched or quit. */
  hidden: boolean;
}

/** An app watched, by its process id. */
interface Watched {
  bundleId: string;
  /** Whether it has had a window since it was watched. */
  had: boolean;
  /** Cancels the look a moment after its last window closed. */
  cancel: (() => void) | null;
}

export class LastWindowQuits {
  private watching = false;
  private readonly watched = new Map<number, Watched>();

  constructor(private readonly deps: LastWindowDeps) {}

  /** The native part, if it has every call this needs. */
  private native(): Required<Native> | null {
    if (this.deps.hidden) return null;
    const native = this.deps.native();
    return native?.regularApps &&
      native.watchApps &&
      native.watchWindows &&
      native.observeWindows &&
      native.unobserveWindows &&
      native.windowCount &&
      native.quitApp
      ? (native as Required<Native>)
      : null;
  }

  /** How it stands, for its row in Settings. */
  status(): SwitchStatus {
    return lastWindowStatus(
      this.deps.on(),
      this.deps.trusted(false),
      this.native() !== null,
    );
  }

  /**
   * About to be turned on: refused where this Mac can't watch windows.
   * macOS is asked for Accessibility the first time, and only now.
   */
  turningOn(): void {
    if (!this.native()) throw new Error('Windows can’t be watched on this Mac');
    this.deps.trusted(true);
  }

  /**
   * Watches, or stops, as the setting, Accessibility and the apps to leave
   * alone now are: at start, as they change, and as the launcher shows,
   * since Accessibility may have been allowed meanwhile.
   */
  sync(): void {
    const native = this.native();
    if (!native || !this.deps.on() || !this.deps.trusted(false)) {
      this.stop();
      return;
    }
    try {
      if (!this.watching) {
        if (!native.watchWindows((pid) => this.changed(pid))) return;
        this.watching = true;
        native.watchApps(() => this.appsChanged());
      }
      this.appsChanged();
    } catch (error) {
      console.warn('[launcher] Windows couldn’t be watched:', error);
    }
  }

  /** An app started or ended, or which to leave alone changed. */
  private appsChanged(): void {
    const native = this.native();
    if (!native || !this.watching) return;
    try {
      const { add, drop } = planWatch(
        new Set(this.watched.keys()),
        readWindowedApps(native.regularApps()),
        this.deps.keep(),
        this.deps.ownBundleId,
      );
      for (const pid of drop) this.forget(native, pid);
      for (const app of add) {
        if (!native.observeWindows(app.pid)) continue;
        const count = readWindowCount(native.windowCount(app.pid));
        this.watched.set(app.pid, {
          bundleId: app.bundleId,
          had: count !== null && count > 0,
          cancel: null,
        });
      }
    } catch (error) {
      console.warn('[launcher] The apps couldn’t be watched:', error);
    }
  }

  /** One of an app's windows opened or closed. */
  private changed(pid: number): void {
    const app = this.watched.get(pid);
    const native = this.native();
    if (!app || !native) return;
    let count: number | null = null;
    try {
      count = readWindowCount(native.windowCount(pid));
    } catch {
      // Not counted: nothing is done.
    }
    const step = afterWindowChange(app.had, count);
    if (step === 'had') {
      app.had = true;
      app.cancel?.();
      app.cancel = null;
    } else if (step === 'wait' && !app.cancel) {
      app.cancel = this.deps.wait(
        () => this.lookAgain(pid),
        LAST_WINDOW_GRACE_MS,
      );
    }
  }

  /** A moment after an app's last window closed: quit, if it still has
   *  none, it is still watched, and it isn't one to leave alone now. */
  private lookAgain(pid: number): void {
    const app = this.watched.get(pid);
    if (!app) return;
    app.cancel = null;
    const native = this.native();
    if (!native || !this.watching || !this.deps.on()) return;
    try {
      const count = readWindowCount(native.windowCount(pid));
      if (count !== null && count > 0) {
        app.had = true;
        return;
      }
      const leave = !watchesApp(
        { pid, bundleId: app.bundleId },
        this.deps.keep(),
        this.deps.ownBundleId,
      );
      if (leave || !quitsNow(app.had, count)) return;
      // Not again until it has a window again, should it stay open.
      app.had = false;
      native.quitApp(pid, false);
    } catch (error) {
      console.warn('[launcher] An app couldn’t be quit:', error);
    }
  }

  private forget(native: Required<Native>, pid: number): void {
    const app = this.watched.get(pid);
    app?.cancel?.();
    this.watched.delete(pid);
    try {
      native.unobserveWindows(pid);
    } catch {
      // It has ended; there is nothing left to let go of.
    }
  }

  /** Turned off, or the launcher is ending: every observer is let go of,
   *  and no app waits to be quit. */
  stop(): void {
    for (const app of this.watched.values()) app.cancel?.();
    const native = this.deps.hidden ? null : this.deps.native();
    if (this.watching || this.watched.size > 0) {
      try {
        for (const pid of this.watched.keys()) native?.unobserveWindows?.(pid);
        native?.watchWindows?.(null);
        native?.watchApps?.(null);
      } catch (error) {
        console.warn('[launcher] Windows couldn’t stop being watched:', error);
      }
    }
    this.watched.clear();
    this.watching = false;
  }
}
