// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's commands in the launcher (Show Offlane Folder,
// Offlane Folder Settings, Save to Offlane Folder Now), and the quiet line
// it says as it shows when the folder needs something. What each does is
// decided in shared/folder/launcherCommands.ts; the folder itself is the
// folder's service's, which this only asks. Its view is held in memory, so
// nothing here reads the folder on the way to showing the panel.
//
// No Electron import.
import { FOLDER_REFUSALS, type FolderView } from '../../../shared/folder/api';
import {
  FOLDER_SETTINGS_COMMAND,
  FOLDER_SETTINGS_PAGE,
  type FolderCommandId,
  folderLineOf,
  folderSubtitles,
  NO_FOLDER_WORDS,
  SAVE_FOLDER_COMMAND,
  SHOW_FOLDER_COMMAND,
  savedNote,
  saveRefusedNote,
  showFolderStep,
} from '../../../shared/folder/launcherCommands';
import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import type { RunResult } from '../../../shared/launcher/types';
import type { ListView } from '../../../shared/launcher/views';
import { type ActionDeps, openInMainWindow } from '../actions';

/** What running a command needs of the launcher. */
type RunDeps = Pick<ActionDeps, 'fx' | 'cameFrom' | 'pageToApp' | 'views'>;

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

  run(id: FolderCommandId, deps: RunDeps): Promise<RunResult> | RunResult {
    switch (id) {
      case 'command:offlane-folder-settings':
        return openInMainWindow(FOLDER_SETTINGS_PAGE, deps);
      case 'command:show-offlane-folder':
        return this.#show(deps);
      case 'command:save-offlane-folder':
        return this.#saveNow(deps);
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

  /** The commands' subtitles in place of their usual one, by id, from the
   *  folder as it stands; none if the service fails to answer, as the
   *  rows then say what they always say. */
  subtitles(): Record<string, string> {
    try {
      return folderSubtitles(this.#deps.view());
    } catch {
      return {};
    }
  }

  #show(deps: RunDeps): RunResult {
    const step = showFolderStep(this.#deps.view());
    switch (step.do) {
      case 'choose':
        // No folder yet: said in the panel, which stays, with the way to
        // choose one under it. Opening Settings unasked left the person
        // guessing why.
        return deps.views.push(chooseFolderView(step.line));
      case 'say':
        return { kind: 'done', hide: false, toast: step.text, slow: true };
      case 'open':
        deps.fx.add({ kind: 'hide' }, { kind: 'open', path: step.path });
        return { kind: 'done', hide: true };
    }
  }

  async #saveNow(deps: RunDeps): Promise<RunResult> {
    // No folder yet: the refusal is said in the panel, which stays, with
    // the way to choose one under it, as Show Offlane Folder says it. A
    // note that hid the panel by itself went unseen.
    const none = () =>
      deps.views.push(
        chooseFolderView(FOLDER_REFUSALS.none, SAVE_FOLDER_COMMAND.title),
      );
    let toast: string;
    try {
      const view = await this.#deps.saveNow();
      if (view.path === null) return none();
      toast = savedNote(view);
    } catch (error) {
      toast = saveRefusedNote(error);
      if (toast === FOLDER_REFUSALS.none) return none();
    }
    // The panel stays to say so, then hides by itself.
    return { kind: 'done', hide: false, toast, thenHide: true, slow: true };
  }
}

/** The view pushed while no folder is chosen, titled for the command run:
 *  the line as its heading, and one row, Offlane Folder Settings' own, so
 *  ↵ opens Settings › Offlane Folder as that command does. */
export function chooseFolderView(
  line: string,
  title: string = SHOW_FOLDER_COMMAND.title,
): ListView {
  return {
    type: 'list',
    title,
    sections: [
      {
        title: line,
        items: [
          {
            id: FOLDER_SETTINGS_COMMAND.id,
            source: 'command',
            title: NO_FOLDER_WORDS.choose,
            subtitle: 'Offlane',
            actions: [...ITEM_ACTIONS.command],
          },
        ],
      },
    ],
  };
}
