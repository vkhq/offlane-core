// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's commands in the launcher (Show Offlane Folder,
// Offlane Folder Settings, Save to Offlane Folder Now), and the quiet line
// it says as it shows when the folder needs something. What each does is
// decided in shared/folder/launcherCommands.ts; the folder itself is the
// folder's service's, which this only asks. Its view is held in memory, so
// nothing here reads the folder on the way to showing the panel.
//
// No Electron import.
import type { FolderView } from '../../../shared/folder/api';
import {
  FOLDER_SETTINGS_PAGE,
  type FolderCommandId,
  folderLineOf,
  savedNote,
  saveRefusedNote,
  showFolderStep,
} from '../../../shared/folder/launcherCommands';
import type { RunResult } from '../../../shared/launcher/types';
import { type ActionDeps, openInMainWindow } from '../actions';

/** What the launcher asks of the folder's service. */
export interface FolderCommandsDeps {
  /** How the folder stands, from memory. */
  view: () => FolderView;
  /** Saves everything waiting, now, and says how the folder then stands. */
  saveNow: () => Promise<FolderView>;
}

export class OfflaneFolderCommands {
  readonly #deps: FolderCommandsDeps;
  /** The problems said already, for as long as Offlane runs. */
  #said: string[] = [];

  constructor(deps: FolderCommandsDeps) {
    this.#deps = deps;
  }

  run(
    id: FolderCommandId,
    deps: Pick<ActionDeps, 'fx' | 'cameFrom' | 'pageToApp'>,
  ): Promise<RunResult> | RunResult {
    switch (id) {
      case 'command:offlane-folder-settings':
        return openInMainWindow(FOLDER_SETTINGS_PAGE, deps);
      case 'command:show-offlane-folder':
        return this.#show(deps);
      case 'command:save-offlane-folder':
        return this.#saveNow();
    }
  }

  /**
   * The line to say as the panel shows, if the folder needs something not
   * said yet; it is then remembered as said. Asked only when the panel has
   * nothing else to say, so a line not asked for waits for a later show.
   */
  lineOnShow(): string | null {
    let view: FolderView;
    try {
      view = this.#deps.view();
    } catch {
      return null;
    }
    const next = folderLineOf(view, this.#said);
    if (!next) return null;
    this.#said = next.said;
    return next.line;
  }

  #show(deps: Pick<ActionDeps, 'fx' | 'cameFrom' | 'pageToApp'>): RunResult {
    const step = showFolderStep(this.#deps.view());
    switch (step.do) {
      case 'settings':
        // No folder yet: where one is chosen.
        return openInMainWindow(FOLDER_SETTINGS_PAGE, deps);
      case 'say':
        return { kind: 'done', hide: false, toast: step.text, slow: true };
      case 'open':
        deps.fx.add({ kind: 'hide' }, { kind: 'open', path: step.path });
        return { kind: 'done', hide: true };
    }
  }

  async #saveNow(): Promise<RunResult> {
    let toast: string;
    try {
      toast = savedNote(await this.#deps.saveNow());
    } catch (error) {
      toast = saveRefusedNote(error);
    }
    // The panel stays to say so, then hides by itself.
    return { kind: 'done', hide: false, toast, thenHide: true, slow: true };
  }
}
