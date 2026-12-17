// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder in the launcher: its three commands (Show Offlane
// Folder, Offlane Folder Settings and Save to Offlane Folder Now), and the one
// quiet line the launcher says as it shows when the folder needs something.
// What each command does with the folder as it stands, and which line is
// said, is decided here, without touching the disk; the launcher's service
// only carries it out. No Electron, Node or React imports, so the app's
// pages load it.
import { FOLDER_REFUSALS, type FolderView } from './api';
import { FOLDER_STATE_WORDS, type FolderState } from './saving';

/** The main window's route for Settings › Offlane Folder. */
export const FOLDER_SETTINGS_PAGE = '/settings/folder';

// Their words are whole phrases: one word alone ("folder", "settings",
// "password") would name them as surely as the commands and apps that word
// always found. They give way to those on a tie (GIVE_WAY in rank.ts), so
// only "offlane folder" here goes by a phrase its title doesn't start with:
// typed, Show Offlane Folder is what is meant.
export const SHOW_FOLDER_COMMAND = {
  id: 'command:show-offlane-folder',
  title: 'Show Offlane Folder',
  keywords: ['offlane folder', 'reveal offlane folder'],
} as const;

export const FOLDER_SETTINGS_COMMAND = {
  id: 'command:offlane-folder-settings',
  title: 'Offlane Folder Settings',
  keywords: [
    'offlane folder password',
    'move offlane folder',
    'check offlane folder',
    'stop using offlane folder',
  ],
} as const;

export const SAVE_FOLDER_COMMAND = {
  id: 'command:save-offlane-folder',
  title: 'Save to Offlane Folder Now',
  keywords: ['save offlane folder'],
} as const;

export const FOLDER_COMMANDS = [
  SHOW_FOLDER_COMMAND,
  FOLDER_SETTINGS_COMMAND,
  SAVE_FOLDER_COMMAND,
] as const;

export type FolderCommandId = (typeof FOLDER_COMMANDS)[number]['id'];

export const isFolderCommand = (id: string): id is FolderCommandId =>
  FOLDER_COMMANDS.some((command) => command.id === id);

/**
 * What the folder needs, as the launcher says it: a state in which it
 * isn't saved to, the password this Mac lacks, or things in it this
 * Offlane leaves alone. `none` and `migrating` need nothing from the
 * person, and nor does a move they started.
 */
export type FolderProblem =
  | Exclude<FolderState, 'none' | 'ready' | 'migrating'>
  | 'newer-things'
  | 'damaged-files';

/** Each line, short enough for the panel. Never a path. */
export const FOLDER_LINES: Readonly<Record<FolderProblem, string>> = {
  away: 'Your Offlane folder can’t be found. Offlane saves to it when it’s back.',
  locked:
    'Type your Offlane folder’s password on this Mac to save what’s private.',
  refused: 'Offlane isn’t allowed to save to your Offlane folder.',
  full: 'The disk with your Offlane folder is full.',
  newer: 'Your Offlane folder needs a newer version of Offlane.',
  elsewhere: 'Another Mac is using your Offlane folder.',
  damaged: 'Your Offlane folder needs checking before Offlane saves to it.',
  restore: 'Offlane can bring back what you had from your Offlane folder.',
  'newer-things':
    'Some things in your Offlane folder need a newer version of Offlane. They’re kept safe.',
  'damaged-files':
    'Some files in your Offlane folder couldn’t be read. They’re left as they are.',
};

/** What the folder needs most now, or null when it needs nothing. The
 *  folder's own state comes first, then the password, then the things in
 *  it. */
export function folderProblemOf(view: FolderView): FolderProblem | null {
  if (view.path === null || view.moving) return null;
  switch (view.state) {
    case 'none':
    case 'migrating':
      return null;
    case 'ready':
      break;
    default:
      return view.state;
  }
  if (view.private === 'locked') return 'locked';
  if (view.newer > 0) return 'newer-things';
  if (view.damaged > 0) return 'damaged-files';
  return null;
}

/** The most problems remembered as said: far more than there are kinds,
 *  so only a run of folders chosen one after another ever reaches it. */
export const MAX_SAID = 64;

/**
 * The line to say as the launcher shows, if any, and what is remembered as
 * said once it has been. Each problem is said once for each folder; one
 * said already stays quiet while Offlane runs, even if it passes and comes
 * back, so a disk unplugged every evening isn't said every morning. Only
 * the first line is said in one show: another waits for the next.
 */
export function folderLineOf(
  view: FolderView,
  said: readonly string[],
): { line: string; said: string[] } | null {
  const problem = folderProblemOf(view);
  if (problem === null || view.path === null) return null;
  const key = `${problem}\u0000${view.path}`;
  if (said.includes(key)) return null;
  return {
    line: FOLDER_LINES[problem],
    said: [...said, key].slice(-MAX_SAID),
  };
}

/** What the folder's commands say while no folder is chosen: the line
 *  Show Offlane Folder shows in the panel, the row under it that opens
 *  Settings › Offlane Folder, and the few words beside Save to Offlane
 *  Folder Now. */
export const NO_FOLDER_WORDS = {
  line: 'You haven’t chosen an Offlane folder yet.',
  choose: 'Choose a Folder in Settings',
  saveSubtitle: 'No Offlane folder chosen yet',
} as const;

/** What Show Offlane Folder does: shows it in Finder, says why it can't,
 *  or, with none chosen, says so in the panel and offers to choose one. */
export type ShowFolderStep =
  | { do: 'open'; path: string }
  | { do: 'say'; text: string }
  | { do: 'choose'; line: string };

export function showFolderStep(view: FolderView): ShowFolderStep {
  if (view.path === null) return { do: 'choose', line: NO_FOLDER_WORDS.line };
  if (view.state === 'away' && !view.moving) {
    return { do: 'say', text: FOLDER_LINES.away };
  }
  return { do: 'open', path: view.path };
}

/** The subtitles the folder's commands have in place of their usual one,
 *  by id: with no folder chosen, Save to Offlane Folder Now says there is
 *  none to save to, before it is run. */
export function folderSubtitles(view: FolderView): Record<string, string> {
  return view.path === null
    ? { [SAVE_FOLDER_COMMAND.id]: NO_FOLDER_WORDS.saveSubtitle }
    : {};
}

/** What Save to Offlane Folder Now says once it has saved what it could. */
export const SAVED_NOTES = {
  saved: 'Saved to your Offlane folder',
  waiting: 'Some changes couldn’t be saved yet. Offlane tries again soon.',
} as const;

/** What Save to Offlane Folder Now says, from the folder as it stands
 *  after saving. */
export function savedNote(view: FolderView): string {
  if (view.path === null) return FOLDER_REFUSALS.none;
  // Nothing is written while an update converts the folder, nor before
  // the folder has been looked at.
  if (view.state === 'migrating') return FOLDER_STATE_WORDS.migrating;
  if (view.state === 'none') return FOLDER_REFUSALS.notNow;
  const problem = folderProblemOf(view);
  if (view.state !== 'ready' && problem !== null) return FOLDER_LINES[problem];
  if (view.waiting > 0) return SAVED_NOTES.waiting;
  // Everything else was saved; what's private, without the password on
  // this Mac, wasn't, and that is said instead.
  if (view.private === 'locked') return FOLDER_LINES.locked;
  return SAVED_NOTES.saved;
}

const REFUSALS: ReadonlySet<string> = new Set(Object.values(FOLDER_REFUSALS));

/** What is said when saving now was refused: the folder's own refusal, as
 *  it is never a path, or that the folder can't be used now. */
export function saveRefusedNote(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return REFUSALS.has(message) ? message : FOLDER_REFUSALS.notNow;
}
