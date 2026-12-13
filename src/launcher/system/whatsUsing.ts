// SPDX-License-Identifier: GPL-3.0-or-later
// What's Using This: the apps that have a file, a folder or a disk open,
// for a file held in the launcher, one chosen, or a disk that won't eject.
// "what's using this", "disk won't eject" and "lsof" name it. Nothing is
// looked at until a row is run.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import { LSOF_FILE, nameOfPath } from '../../../shared/system/inUse';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const WHATS_USING = card({
  id: 'whats-using',
  title: 'What’s Using This',
  phrases: [
    'what is using this',
    "what's using this",
    'what is using this file',
    "what's using this file",
    'what is using this folder',
    "what's using this folder",
    'what is using this disk',
    "what's using this disk",
    'who is using this file',
    "who's using this file",
    'file in use',
    'file is in use',
    'disk in use',
    "disk won't eject",
    "drive won't eject",
    "can't eject",
    'cannot eject',
    "can't eject disk",
    'eject failed',
    'lsof',
  ],
  program: { file: LSOF_FILE, args: [] },
  screen: 'list',
});

/** The most held files offered a row each. */
export const MAX_IN_USE_ROWS = 5;

const DISK_ROW = phraseItemId(WHATS_USING.id, 'disk');
const CHOOSE_ROW = phraseItemId(WHATS_USING.id, 'choose');
/** A held file's row, named by a short hash of its path, so that a row run
 *  after the held files changed reaches the file it named, or none, and
 *  no path is put in an id. */
const heldRow = (path: string) =>
  phraseItemId(WHATS_USING.id, `held-${hashOf(path)}`);

/** FNV-1a, 32 bits, as hex. */
export function hashOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at += 1) {
    hash ^= text.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export interface WhatsUsingRowsDeps {
  /** The files and folders held in the launcher, by path. */
  held: () => readonly string[];
  /** Asks for a file or folder; null if none was chosen. */
  choose: () => Promise<string | null>;
  openPath: (path: string) => Promise<RunResult>;
  openDisks: () => Promise<RunResult>;
}

/** A row for each file held, then one for a disk, and one to choose. */
export const whatsUsingFeature = (deps: WhatsUsingRowsDeps): PhraseFeature => ({
  rows: (match) => {
    const disk = /eject|disk|drive/.test(match.phrase);
    const held = deps
      .held()
      .slice(0, MAX_IN_USE_ROWS)
      .map(
        (path): LauncherItem => ({
          id: heldRow(path),
          source: 'phrase',
          title: `What’s Using ${nameOfPath(path)}`,
          subtitle: 'The apps that have it open',
          actions: ['run'],
        }),
      );
    const diskRow: LauncherItem = {
      id: DISK_ROW,
      source: 'phrase',
      title: 'What’s Using a Disk…',
      subtitle: 'What keeps a disk from ejecting',
      command: 'lsof +f --',
      enter: 'Choose a Disk',
      actions: ['run'],
    };
    const chooseRow: LauncherItem = {
      id: CHOOSE_ROW,
      source: 'phrase',
      title: 'What’s Using a File or Folder…',
      subtitle: 'The apps that have it open',
      command: 'lsof',
      enter: 'Choose a File',
      actions: ['run'],
    };
    return disk ? [diskRow, ...held, chooseRow] : [...held, diskRow, chooseRow];
  },
  run: async (_run, _match, row) => {
    if (row.id === DISK_ROW) return deps.openDisks();
    if (row.id === CHOOSE_ROW) {
      const path = await deps.choose();
      return path === null
        ? { kind: 'done', hide: false }
        : deps.openPath(path);
    }
    const path = deps.held().find((one) => heldRow(one) === row.id);
    if (path === undefined) throw new Error('That isn’t held any more');
    return deps.openPath(path);
  },
});
