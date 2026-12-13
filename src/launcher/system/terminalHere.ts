// SPDX-License-Identifier: GPL-3.0-or-later
// Open Terminal Here: "terminal here" opens Terminal in a folder held in
// the launcher, in the folder a held file is in, in the folder Finder
// shows, or else in one chosen; "terminal in projects" offers the folders
// of that name the file index knows. Finder is asked, and a folder chosen,
// only once a row is run. A folder is opened only if it is there, and only
// by its whole path, as one argument of its own.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  folderFor,
  lastPart,
  MAX_TERMINAL_ROWS,
  OPEN_FILE,
  TERMINAL_APP,
  terminalCommand,
  whereShown,
} from '../../../shared/system/terminalHere';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { note } from './readList';
import { hashOf } from './whatsUsing';

export const TERMINAL_HERE = card({
  id: 'terminal-here',
  title: 'Open Terminal Here',
  phrases: [
    'terminal here',
    'open terminal here',
    'open a terminal here',
    'new terminal here',
    'terminal in this folder',
    'open terminal in this folder',
    'terminal in {name}',
    'open terminal in {name}',
    'open a terminal in {name}',
    'cd {name}',
  ],
  program: { file: OPEN_FILE, args: ['-a', TERMINAL_APP] },
  screen: 'list',
});

const HERE_ROW = phraseItemId(TERMINAL_HERE.id, 'here');
/** A held file's row, or a named folder's, by a short hash of its path, so
 *  that a row run after what is held changed reaches the one it named, or
 *  none, and no path is put in an id. */
const heldRow = (path: string) =>
  phraseItemId(TERMINAL_HERE.id, `held-${hashOf(path)}`);
const namedRow = (path: string) =>
  phraseItemId(TERMINAL_HERE.id, `named-${hashOf(path)}`);

export interface TerminalHereDeps {
  /** The files and folders held in the launcher, by path. */
  held: () => readonly string[];
  /** Whether a path is a folder that is there now. */
  isFolder: (path: string) => boolean;
  /** The folders of a name that the file index knows, most lately
   *  changed first. */
  named: (name: string) => readonly string[];
  /** The folder Finder shows, or the one selected in it, asked only once
   *  a row is run; null where Finder isn't in front or may not be asked. */
  finderFolder: () => Promise<string | null>;
  /** Asks for a file or folder; null if none was chosen. */
  choose: () => Promise<string | null>;
  /** Opens Terminal in a folder, and the panel goes. No default: a test
   *  must give a fake. */
  open: (folder: string) => Promise<RunResult>;
  home: string;
}

export const terminalHereFeature = (deps: TerminalHereDeps): PhraseFeature => {
  /** The rows for what is held: each folder held, and the folder each
   *  file held is in, once. */
  const heldRows = (): { id: string; folder: string; of: string }[] => {
    const seen = new Set<string>();
    const rows: { id: string; folder: string; of: string }[] = [];
    for (const path of deps.held()) {
      const folder = folderFor(path, deps.isFolder(path));
      if (seen.has(folder)) continue;
      seen.add(folder);
      rows.push({ id: heldRow(path), folder, of: path });
      if (rows.length === MAX_TERMINAL_ROWS) break;
    }
    return rows;
  };

  const namedRows = (name: string) =>
    deps
      .named(name)
      .slice(0, MAX_TERMINAL_ROWS)
      .map((folder) => ({ id: namedRow(folder), folder }));

  const row = (id: string, folder: string, subtitle: string): LauncherItem => ({
    id,
    source: 'phrase',
    title: `Open Terminal in ${lastPart(folder)}`,
    subtitle,
    command: terminalCommand(folder),
    enter: 'Open Terminal',
    actions: ['run'],
  });

  /** Opens Terminal in a folder, if it is there now. */
  const openIn = (folder: string): Promise<RunResult> | RunResult =>
    deps.isFolder(folder)
      ? deps.open(folder)
      : note('That folder isn’t there any more', true);

  return {
    rows: ({ blanks }) => {
      if (blanks.name !== undefined) {
        const found = namedRows(blanks.name).map(({ id, folder }) =>
          row(id, folder, whereShown(folder, deps.home)),
        );
        return found.length > 0
          ? found
          : [
              {
                id: HERE_ROW,
                source: 'phrase',
                title: 'Open Terminal in a Folder…',
                subtitle: `No folder called ${blanks.name} was found`,
                command: terminalCommand(),
                enter: 'Choose a Folder',
                actions: ['run'],
              },
            ];
      }
      return [
        ...heldRows().map(({ id, folder, of }) =>
          row(
            id,
            folder,
            folder === of
              ? whereShown(folder, deps.home)
              : `Where ${lastPart(of)} is`,
          ),
        ),
        {
          id: HERE_ROW,
          source: 'phrase',
          title: 'Open Terminal Here',
          subtitle: 'In the folder Finder shows, or one you choose',
          command: terminalCommand(),
          actions: ['run'],
        },
      ];
    },
    run: async (_run, { blanks }, row): Promise<RunResult> => {
      if (row.id === HERE_ROW) {
        const shown =
          blanks.name === undefined
            ? await deps.finderFolder().catch(() => null)
            : null;
        if (shown !== null) return openIn(shown);
        const chosen = await deps.choose();
        if (chosen === null) return { kind: 'done', hide: false };
        return openIn(folderFor(chosen, deps.isFolder(chosen)));
      }
      const found =
        blanks.name === undefined
          ? heldRows().find(({ id }) => id === row.id)
          : namedRows(blanks.name).find(({ id }) => id === row.id);
      if (!found) throw new Error('That isn’t offered any more');
      return openIn(found.folder);
    },
  };
};
