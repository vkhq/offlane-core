// SPDX-License-Identifier: GPL-3.0-or-later
// Snippets as they join the Offlane folder: each is a locked file of its
// own there, written by the folder's one owner. What is taken in from the
// folder is checked as a snippet typed in is, kept in the launcher's
// database, and shown once everything taken in is put in place at once.
//
// No Electron import, so unit tests load it.
import type { Fields } from '../../../shared/folder/envelope';
import {
  checkSnippet,
  snippetFields,
} from '../../../shared/folder/lockedItems';
import type { ListedKind } from '../../folder/inStep';
import type { FolderTold } from '../../folder/joining';
import type { Snippets } from './snippets';

type Kept = Pick<
  Snippets,
  | 'folderIds'
  | 'folderChanges'
  | 'folderRead'
  | 'folderTakeIn'
  | 'folderRemove'
  | 'folderList'
  | 'folderDrop'
  | 'folderListed'
  | 'folderWanted'
  | 'tellFolder'
>;

/** Snippets as a kind of the Offlane folder. */
export function snippetsKind(snippets: Kept): ListedKind {
  return {
    kind: 'snippet',
    list: () => snippets.folderIds(),
    changes: () => snippets.folderChanges(),
    async read(id) {
      const read = await snippets.folderRead(id);
      return read && { value: snippetFields(read.item), changed: read.changed };
    },
    check(_id, value: Readonly<Fields>) {
      const item = checkSnippet(value);
      return item && snippetFields(item);
    },
    async takeIn(id, value, changed) {
      const item = checkSnippet(value);
      if (!item) throw new Error('Not a snippet');
      await snippets.folderTakeIn(id, item, changed);
    },
    remove: (id) => snippets.folderRemove(id),
    search: {
      prepare: (ids) => snippets.folderList(ids),
      drop: (id) => snippets.folderDrop(id),
      ids: () => snippets.folderListed(),
      wanted: () => snippets.folderWanted(),
    },
  };
}

/** Joins snippets to the folder through `inStep`, and has them tell it of
 *  each change and deletion from then on. */
export function joinSnippets(
  inStep: FolderTold & { join(part: ListedKind): void },
  snippets: Kept,
): void {
  inStep.join(snippetsKind(snippets));
  snippets.tellFolder(inStep);
}
