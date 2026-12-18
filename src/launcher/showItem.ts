// SPDX-License-Identifier: GPL-3.0-or-later
// Showing the panel at one item, by its id, for a button elsewhere that
// points to it: a script that waits to be approved on this Mac, or a
// quicklink whose folder isn't on it. Only what is shown is decided here:
// the item's row alone, which runs only as any row does, by ↵ or ⌘K; or a
// quicklink's form with its folder button to be pressed. Nothing is run,
// opened or chosen by being shown. No Electron import: every part is passed
// in, so unit tests load it.
import type { Effect } from '../../shared/launcher/effects';
import { quicklinkIdOf } from '../../shared/launcher/quicklinks';
import { scriptIdOf } from '../../shared/launcher/scripts';
import type { LauncherItem, RunResult } from '../../shared/launcher/types';
import type { ListView } from '../../shared/launcher/views';

type Pushed = Extract<RunResult, { kind: 'push' }>;

export interface ShowItemDeps {
  /** A script's row, handed out so it can be acted on; null if there is
   *  no such script. */
  scriptRow: (itemId: string) => LauncherItem | null;
  /** A quicklink's row, by the quicklink's id; null if there is none. */
  quicklinkRow: (id: string) => LauncherItem | null;
  /** The form that changes a quicklink, opened as a view. */
  quicklinkForm: (id: string) => Pushed;
  /** The name of the form's button that chooses a file or folder. */
  folderButton: string;
  /** Opens a list as a view. */
  push: (view: ListView) => Pushed;
}

/** Said of an id that names nothing there now. */
export const NOT_THERE = 'That isn’t in the launcher any more';

/** Said of an item of a kind that isn't shown this way. */
export const NOT_SHOWN = 'That can’t be shown in the launcher';

/** Said when a folder is asked for of anything but a quicklink. */
export const NO_FOLDER = 'Only a quicklink has a folder to choose';

/**
 * What the screen is asked to do to show `itemId`: the panel, with a view
 * of that row alone, or, with `chooseFolder`, a quicklink's form with its
 * folder button pressed. Throws, with what to say, for an item that isn't
 * there or isn't shown so; then nothing is opened.
 */
export function showItemEffects(
  itemId: string,
  chooseFolder: boolean,
  deps: ShowItemDeps,
): Effect[] {
  const quicklink = quicklinkIdOf(itemId);
  if (quicklink !== null) {
    const row = deps.quicklinkRow(quicklink);
    if (!row) throw new Error(NOT_THERE);
    if (chooseFolder) {
      const { viewId, view } = deps.quicklinkForm(quicklink);
      return [{ kind: 'pushView', viewId, view, press: deps.folderButton }];
    }
    return [rowAlone(row, deps)];
  }
  if (scriptIdOf(itemId) !== null) {
    if (chooseFolder) throw new Error(NO_FOLDER);
    const row = deps.scriptRow(itemId);
    if (!row) throw new Error(NOT_THERE);
    return [rowAlone(row, deps)];
  }
  throw new Error(chooseFolder ? NO_FOLDER : NOT_SHOWN);
}

/** A view of one row, which is the one selected as it shows. */
function rowAlone(row: LauncherItem, deps: ShowItemDeps): Effect {
  const { viewId, view } = deps.push({
    type: 'list',
    title: row.title,
    sections: [{ items: [row] }],
  });
  return { kind: 'pushView', viewId, view };
}
