// SPDX-License-Identifier: GPL-3.0-or-later
// Saved signatures as they join the Offlane folder: each one kept on this
// Mac is a locked file of its own there, written by the folder's one owner.
// One kept only until Offlane quits never is. One taken in is checked as a
// kept one is read, and its picture made again from its pixels, as one a
// page sent is, before it is kept.
//
// No Electron import, so unit tests load it.
import {
  checkSignatureItem,
  signatureFields,
} from '../../shared/folder/lockedItems';
import type { ListedKind } from '../folder/inStep';
import { type FolderTold, WorkingIds } from '../folder/joining';
import type { SignatureStore } from './signatures';

type Kept = Pick<
  SignatureStore,
  | 'folderIds'
  | 'folderShown'
  | 'folderHas'
  | 'folderRead'
  | 'folderTakeIn'
  | 'folderRemove'
  | 'tellFolder'
>;

/** Saved signatures as a kind of the Offlane folder. They are few, so they
 *  count no changes and are compared at every start; their list is the
 *  store's own, which lists one taken in once everything taken in is put
 *  in place, at once. */
export function signaturesKind(store: Kept): ListedKind {
  return {
    kind: 'signature',
    list: () => store.folderIds(),
    async read(id) {
      const read = await store.folderRead(id);
      return (
        read && { value: signatureFields(read.item), changed: read.changed }
      );
    },
    check(id, value) {
      const checked = checkSignatureItem(id, value);
      return checked && signatureFields(checked.item);
    },
    async takeIn(id, value) {
      const checked = checkSignatureItem(id, value);
      if (!checked) throw new Error('Not a signature');
      const { png: _text, ...item } = checked.item;
      await store.folderTakeIn(id, item, checked.png);
    },
    remove: (id) => store.folderRemove(id),
    search: new WorkingIds({
      list: () => store.folderIds(),
      has: (id) => store.folderHas(id),
      shown: (ids) => store.folderShown(ids),
    }),
  };
}

/** Joins saved signatures to the folder through `inStep`, and has them
 *  tell it of each kept or deleted from then on. */
export function joinSignatures(
  inStep: FolderTold & { join(part: ListedKind): void },
  store: Kept,
): void {
  inStep.join(signaturesKind(store));
  store.tellFolder(inStep);
}
