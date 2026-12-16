// SPDX-License-Identifier: GPL-3.0-or-later
// Pad as it joins the Offlane folder: each page and each picture is a
// locked file of its own there, written by the folder's one owner. Pages
// join before pictures, so a picture taken in finds its page there to say
// whether it is shown. A picture too large for the folder stays on this Mac
// only.
//
// No Electron import, so unit tests load it.
import {
  checkPadPage,
  checkPadPicture,
  padPageFields,
  padPictureFields,
} from '../../shared/folder/lockedItems';
import type { ListedKind } from '../folder/inStep';
import { type FolderTold, WorkingIds } from '../folder/joining';
import type { Pad } from './pages';

type Kept = Pick<
  Pad,
  | 'folderIds'
  | 'folderChanges'
  | 'folderPage'
  | 'folderPicture'
  | 'folderHasPicture'
  | 'folderTakePage'
  | 'folderTakePicture'
  | 'folderRemove'
  | 'folderList'
  | 'folderDrop'
  | 'folderListed'
  | 'folderWanted'
  | 'tellFolder'
>;

/** Pad's pages as a kind of the Offlane folder. */
export function padPagesKind(pad: Kept): ListedKind {
  return {
    kind: 'pad',
    list: () => pad.folderIds('pad'),
    changes: () => pad.folderChanges('pad'),
    async read(id) {
      const read = await pad.folderPage(id);
      return read && { value: padPageFields(read.item), changed: read.changed };
    },
    check(_id, value) {
      const item = checkPadPage(value);
      return item && padPageFields(item);
    },
    async takeIn(id, value, changed) {
      const item = checkPadPage(value);
      if (!item) throw new Error('Not a page');
      await pad.folderTakePage(id, item, changed);
    },
    remove: (id) => pad.folderRemove('pad', id),
    search: {
      prepare: (ids) => pad.folderList(ids),
      drop: (id) => pad.folderDrop(id),
      ids: () => pad.folderListed(),
      wanted: () => pad.folderWanted(),
    },
  };
}

/** Pad's pictures as a kind of the Offlane folder. They show in no list
 *  of their own: their pages do. */
export function padPicturesKind(pad: Kept): ListedKind {
  return {
    kind: 'padPicture',
    list: () => pad.folderIds('padPicture'),
    changes: () => pad.folderChanges('padPicture'),
    async read(id) {
      const read = await pad.folderPicture(id);
      return (
        read && { value: padPictureFields(read.item), changed: read.changed }
      );
    },
    check(_id, value) {
      const item = checkPadPicture(value);
      return item && padPictureFields(item);
    },
    async takeIn(id, value, changed) {
      const item = checkPadPicture(value);
      if (!item) throw new Error('Not a picture');
      await pad.folderTakePicture(id, item, changed);
    },
    remove: (id) => pad.folderRemove('padPicture', id),
    search: new WorkingIds({
      list: () => pad.folderIds('padPicture'),
      has: (id) => pad.folderHasPicture(id),
    }),
  };
}

/** Joins Pad to the folder through `inStep`, pages first, and has it tell
 *  it of each change and deletion from then on. */
export function joinPad(
  inStep: FolderTold & { join(part: ListedKind): void },
  pad: Kept,
): void {
  inStep.join(padPagesKind(pad));
  inStep.join(padPicturesKind(pad));
  pad.tellFolder(inStep);
}
