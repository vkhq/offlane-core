// SPDX-License-Identifier: GPL-3.0-or-later
// What the main window asks of the launcher's side of main: the rows of
// tools offered for files dropped or pasted on Home or History, worked out
// as the launcher works them out for files it holds. No Electron, Node or
// React imports, so main, the preload, the page and the unit tests load it.
import type { FileKind } from '../fileKinds';
import type { OutputRef, SettingValue } from '../tools';
import type { SavedFile } from '../types';
import type { HeldRow } from './held';

export const WINDOW_IPC = {
  /** page → main: the files given, by path (from the preload) or token. */
  actionsFor: 'window:actions-for',
  /** page → main: hides Offlane, so the app it was opened from is back;
   *  the run's job id, whose result goes with it. */
  handBack: 'window:hand-back',
  /** page → main: opens the launcher holding the page's files or what its
   *  runs made (⌘⇧K). */
  openLauncher: 'window:open-launcher',
} as const;

/** What ⌘⇧K hands the launcher: the page's files, or what its runs made,
 *  by their jobs. */
export interface LauncherRequest {
  files?: GivenFile[];
  jobs?: string[];
}

/** One of the files given, as the preload names it to main: the path of a
 *  real File, which only the preload can see, a saved file's token, or what
 *  a run or a download made, by its job. */
export type GivenFile =
  | { path: string }
  | { token: string }
  | { output: OutputRef };

/** A row offered for the files given, and what opening its tool fills in. */
export interface WindowRow extends HeldRow {
  /** The values its tool opens with: those a run of it would use, worked
   *  out in main. */
  values?: Record<string, SettingValue>;
  /** Which of the files given it is for, by place, when not all of them. */
  files?: number[];
  /** Its tool joins the files, in the order Finder sorts their names. */
  byName?: true;
}

/** What can be done with files given to the main window. */
export interface WindowActions {
  /** One file's name, or "3 videos". */
  label: string;
  kind: FileKind;
  count: number;
  rows: WindowRow[];
  /** Why there is nothing to do, if so. */
  note?: string;
}

/** What the main window's preload exposes as `window.windowActions`. */
export interface WindowActionsApi {
  /** The rows for these files: those dropped (real Files) or pasted. */
  actionsFor(items: readonly (File | SavedFile)[]): Promise<WindowActions>;
  /** The same, for what earlier runs or downloads made (What's Next?). */
  actionsForOutputs(outputs: readonly OutputRef[]): Promise<WindowActions>;
  /** Back to the app the tool was opened from, with the run's result. */
  handBack(jobId?: string): Promise<void>;
  /** Opens the launcher holding these: what runs made (by job), else the
   *  page's files; with neither, empty. */
  openLauncher(what: {
    jobs?: readonly string[];
    items?: readonly (File | SavedFile)[];
  }): Promise<void>;
}

/** Parts of macOS that can be in front for a moment, as while a question of
 *  its own is on screen, and are no app to go back to by name. */
const MAC_PARTS: ReadonlySet<string> = new Set([
  'com.apple.UserNotificationCenter',
  'com.apple.notificationcenterui',
  'com.apple.SecurityAgent',
  'com.apple.accessibility.universalAccessAuthWarn',
  'com.apple.coreservices.uiagent',
  'com.apple.controlcenter',
  'com.apple.dock',
  'com.apple.loginwindow',
  'com.apple.Spotlight',
]);

/**
 * What a tool opened from the launcher says it goes back to: the app that
 * was in front as the launcher showed, by name; "" where its name isn't
 * known, which says only "Back"; none when that was Offlane itself.
 */
export function handBackName(
  front: { bundleId: string; name: string } | null | undefined,
  ownBundleId: string,
): string | null {
  if (!front) return '';
  if (front.bundleId === ownBundleId) return null;
  if (MAC_PARTS.has(front.bundleId)) return '';
  const name = front.name.trim();
  return name.length > 0 && name.length <= 64 && !/[\p{C}]/u.test(name)
    ? name
    : '';
}

/** The Back button's words: "Back to Safari", or "Back". */
export const handBackLabel = (name: string) =>
  name ? `Back to ${name}` : 'Back';

/**
 * Whether a page opened from the launcher offers to go back: once a run of
 * it has finished, and none is still going, so the person isn't sent away
 * from work under way.
 */
export function handBackShown(
  name: string | null | undefined,
  runs: readonly string[],
): boolean {
  if (name === null || name === undefined) return false;
  return (
    runs.includes('done') &&
    !runs.some((status) => status === 'running' || status === 'queued')
  );
}

/** The most files asked about at once: the most a run takes. */
export const MAX_GIVEN = 1000;

/**
 * What picking a row in the main window does: opens its tool with the
 * files and its values, the window being there to see it; a row that
 * can't be done for these files only says why. A toolkit missing is
 * installed on the tool's own page, and a PDF's password given there, so
 * a row with a fix opens.
 */
export function windowStep(
  row: Pick<HeldRow, 'blocked'>,
): { step: 'open' } | { step: 'say'; note: string } {
  if (row.blocked && !row.blocked.fix) {
    return { step: 'say', note: row.blocked.reason };
  }
  return { step: 'open' };
}

/** The files a row opens its tool with, of those given, in order: those it
 *  is for, by name for a tool that joins them. */
export function rowFiles<T>(
  row: Pick<WindowRow, 'files' | 'byName'>,
  given: readonly T[],
  nameOf: (item: T) => string,
): T[] {
  const mine = row.files
    ? row.files.flatMap((at) => (at in given ? [given[at]] : []))
    : [...given];
  return row.byName
    ? mine.sort((a, b) =>
        nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true }),
      )
    : mine;
}
