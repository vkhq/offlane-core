// SPDX-License-Identifier: GPL-3.0-or-later
// Close Last Window Quits: an app whose last window is closed is quit, as
// if the person had pressed ⌘Q. Which apps are watched, and when one is
// quit, are decided here; the core's native part watches the windows and
// asks the app to quit. No Electron, Node or React imports, so the launcher
// page, the core and the unit tests all load it.
import type { ExcludedApp } from './clipboard';

/** An app that runs with a Dock icon, as the native part lists it. */
export interface WindowedApp {
  pid: number;
  bundleId: string;
}

/** Finder, which is never quit: it is the desktop too. */
export const FINDER_ID = 'com.apple.finder';

/** How long after an app's last window closes it is looked at again, and
 *  quit if it still has none, in ms: an app often closes one window as it
 *  opens the next. */
export const LAST_WINDOW_GRACE_MS = 1500;

/** The apps the native part listed, checked: anything that isn't one is
 *  passed over. */
export function readWindowedApps(value: unknown): WindowedApp[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((one: unknown) => {
    if (!one || typeof one !== 'object') return [];
    const { pid, bundleId } = one as Record<string, unknown>;
    return Number.isSafeInteger(pid) &&
      (pid as number) > 0 &&
      typeof bundleId === 'string'
      ? [{ pid: pid as number, bundleId }]
      : [];
  });
}

/** How many windows an app has, as the native part said it: null where it
 *  couldn't tell. */
export const readWindowCount = (value: unknown): number | null =>
  Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : null;

/**
 * Whether an app is watched: never Finder, Offlane itself, one with no
 * bundle id to know it by, or one the person chose to leave alone. Apps
 * that live in the menu bar are never listed to begin with.
 */
export function watchesApp(
  app: WindowedApp,
  keep: readonly Pick<ExcludedApp, 'bundleId'>[],
  ownBundleId: string,
): boolean {
  const id = app.bundleId;
  return (
    id !== '' &&
    id !== FINDER_ID &&
    id !== ownBundleId &&
    !keep.some(({ bundleId }) => bundleId === id)
  );
}

/**
 * What to do as the apps that run change: the apps to start watching, and
 * the process ids no longer to watch, because they ended or are now left
 * alone.
 */
export function planWatch(
  watched: ReadonlySet<number>,
  running: readonly WindowedApp[],
  keep: readonly Pick<ExcludedApp, 'bundleId'>[],
  ownBundleId: string,
): { add: WindowedApp[]; drop: number[] } {
  const wanted = new Map(
    running
      .filter((app) => watchesApp(app, keep, ownBundleId))
      .map((app) => [app.pid, app]),
  );
  return {
    add: [...wanted.values()].filter(({ pid }) => !watched.has(pid)),
    drop: [...watched].filter((pid) => !wanted.has(pid)),
  };
}

/**
 * What a change in an app's windows means: it has some now, so its last
 * closing is to be watched for ('had'); its last has just closed, so it is
 * looked at again in a moment ('wait'); or nothing. An app that never had a
 * window since it was watched is never quit, and neither is one whose
 * windows can't be counted.
 */
export function afterWindowChange(
  had: boolean,
  count: number | null,
): 'had' | 'wait' | null {
  if (count === null) return null;
  if (count > 0) return 'had';
  return had ? 'wait' : null;
}

/** Whether to quit, a moment after its last window closed: only if it
 *  still has none. */
export const quitsNow = (had: boolean, count: number | null) =>
  had && count === 0;

/** How it stands, for its row in Settings. */
export interface SwitchStatus {
  /** The permissions it needs that macOS hasn't given. */
  missing: 'accessibility'[];
  /** Why it can't work here, in a plain sentence. */
  problem?: string;
}

/** The sentence shown where this Mac can't watch windows. */
export const CANT_WATCH_WINDOWS = 'Windows can’t be watched on this Mac';

/** How it stands: only once it is turned on is anything said. */
export function lastWindowStatus(
  on: boolean,
  trusted: boolean,
  canWatch: boolean,
): SwitchStatus {
  if (!on) return { missing: [] };
  if (!canWatch) return { missing: [], problem: CANT_WATCH_WINDOWS };
  return { missing: trusted ? [] : ['accessibility'] };
}
