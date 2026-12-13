// SPDX-License-Identifier: GPL-3.0-or-later
// Split and Join: "split file", "join parts". A row for each file held in
// the launcher that is over 10 MB, to split it, and for each first part
// held (".part001"), to join it; and one to choose a file. Nothing is read
// but a held file's size until a row is run.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  isFirstPart,
  MIN_SPLIT_BYTES,
  partOf,
} from '../../../shared/system/splitFiles';
import { lastPart } from '../../../shared/system/terminalHere';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { note } from './readList';
import { hashOf } from './whatsUsing';

export const SPLIT_JOIN = card({
  id: 'split-join',
  title: 'Split and Join',
  phrases: [
    'split file',
    'split a file',
    'split this file',
    'split a large file',
    'split a big file',
    'split into parts',
    'split file into parts',
    'join files',
    'join parts',
    'join these parts',
    'join split file',
    'join split files',
    'join file parts',
    'split and join',
    'split or join',
  ],
  screen: 'list',
});

/** The most held files offered a row each. */
export const MAX_SPLIT_ROWS = 5;

const CHOOSE_ROW = phraseItemId(SPLIT_JOIN.id, 'choose');
const heldRow = (path: string) =>
  phraseItemId(SPLIT_JOIN.id, `held-${hashOf(path)}`);

export interface SplitJoinRowsDeps {
  /** The files and folders held in the launcher, by path. */
  held: () => readonly string[];
  /** A file's size; null for a folder, or one that isn't there. */
  sizeOf: (path: string) => number | null;
  /** Asks for a file; null if none was chosen. */
  choose: () => Promise<string | null>;
  openSplit: (path: string) => RunResult;
  openJoin: (first: string) => RunResult;
}

/** What a held file is offered: to join it, to split it, or nothing. */
function offerFor(
  path: string,
  sizeOf: (path: string) => number | null,
): 'join' | 'split' | null {
  if (isFirstPart(lastPart(path))) return 'join';
  const size = sizeOf(path);
  return size !== null && size > MIN_SPLIT_BYTES ? 'split' : null;
}

export const splitJoinFeature = (deps: SplitJoinRowsDeps): PhraseFeature => {
  const held = () =>
    deps
      .held()
      .map((path) => ({ path, offer: offerFor(path, deps.sizeOf) }))
      .filter(({ offer }) => offer !== null)
      .slice(0, MAX_SPLIT_ROWS);

  return {
    rows: () => [
      ...held().map(
        ({ path, offer }): LauncherItem => ({
          id: heldRow(path),
          source: 'phrase',
          title:
            offer === 'join'
              ? `Join into ${partOf(lastPart(path))?.of ?? lastPart(path)}…`
              : `Split ${lastPart(path)}…`,
          subtitle:
            offer === 'join'
              ? 'Every part, into one file beside them'
              : 'Into parts of 25 MB, 100 MB or 1 GB, beside it',
          actions: ['run'],
        }),
      ),
      {
        id: CHOOSE_ROW,
        source: 'phrase',
        title: 'Split or Join a File…',
        subtitle: 'A file over 10 MB, or the first of its parts',
        enter: 'Choose a File',
        actions: ['run'],
      },
    ],
    run: async (_run, _match, row): Promise<RunResult> => {
      let path: string | undefined;
      if (row.id === CHOOSE_ROW) {
        const chosen = await deps.choose();
        if (chosen === null) return { kind: 'done', hide: false };
        path = chosen;
      } else {
        path = held().find((one) => heldRow(one.path) === row.id)?.path;
        if (path === undefined) throw new Error('That isn’t held any more');
      }
      switch (offerFor(path, deps.sizeOf)) {
        case 'join':
          return deps.openJoin(path);
        case 'split':
          return deps.openSplit(path);
        default:
          return note('Only a file over 10 MB can be split', true);
      }
    },
  };
};
