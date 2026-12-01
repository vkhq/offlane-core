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
} as const;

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
}

/** The most files asked about at once: the most a run takes. */
export const MAX_GIVEN = 1000;

/**
 * What picking a row in the main window does: opens its tool with the
 * files and its values, the window being there to see it; a row that
 * can't be done for these files only says why. A toolkit missing is
 * installed on the tool's own page, so that row opens.
 */
export function windowStep(
  row: Pick<HeldRow, 'blocked'>,
): { step: 'open' } | { step: 'say'; note: string } {
  if (row.blocked && row.blocked.fix !== 'install-toolkit') {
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
