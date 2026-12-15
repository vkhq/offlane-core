// SPDX-License-Identifier: GPL-3.0-or-later
// Which copy wins: the working copy Offlane runs from, or the portable copy
// in the support folder. A change made in Offlane is written to the folder;
// only a deletion the person made deletes a file; something missing from
// the working copy is taken back from the folder. So an empty or damaged
// working copy never empties the folder. Scripts are the exception: the
// folder holds their only copy, so it is what counts. No Electron, Node or
// React imports.

/** How a whole folder may be used at start, before any item is looked at. */
export type FolderUse =
  /** Compare each item and carry on. */
  | { action: 'carry-on' }
  /** The folder names another Mac as its user: nothing is written, and the
   *  person is asked to Use It on This Mac or Choose Another Folder. */
  | { action: 'elsewhere' }
  /** The working copy can't be read, or its Keychain key is gone: nothing is
   *  written, and Offlane offers to bring everything back from the folder. */
  | { action: 'offer-restore' };

/** What the working copy is like as a whole. */
export type WorkingCopy = 'ok' | 'unreadable' | 'key-gone';

/**
 * How the folder may be used: `usedBy` is the Mac the folder names as its
 * user, null where it names none yet, and `thisMac` this Mac's own id.
 * Another Mac's folder is asked about first, as nothing should be taken
 * from it or written to it until the person says it is theirs here.
 */
export function folderUse(state: {
  usedBy: string | null;
  thisMac: string;
  workingCopy: WorkingCopy;
}): FolderUse {
  if (state.usedBy !== null && state.usedBy !== state.thisMac) {
    return { action: 'elsewhere' };
  }
  if (state.workingCopy !== 'ok') return { action: 'offer-restore' };
  return { action: 'carry-on' };
}

/** One item in the working copy. */
export type WorkingItem =
  | 'present'
  | 'absent'
  /** Taken out by the person in Offlane, and not yet out of the folder. */
  | 'deleted';

/** One item's file in the support folder, against the working copy. */
export type SupportItem =
  /** What the working copy would write. */
  | 'same'
  /** Something else: changed by hand, or by Offlane before a stop. */
  | 'differs'
  | 'absent'
  /** Not a sound file: cut short, changed by one byte, or not the item its
   *  place says. */
  | 'damaged'
  /** Written for a later Offlane, which this one can't use. */
  | 'newer';

/** What is done with one item. */
export type ItemAction =
  /** Nothing to do. */
  | 'none'
  /** Write the folder's file from the working copy. */
  | 'write'
  /** Delete the folder's file. */
  | 'delete'
  /** Take the item into the working copy from the folder's file. */
  | 'take-in'
  /** Take the item out of the working copy, as it was taken out of the
   *  folder. Only for kinds whose only copy is in the folder. */
  | 'drop'
  /** Leave the file as it is, and count it: it is a later Offlane's, or
   *  damaged with nothing here to write in its place. */
  | 'leave';

/**
 * What is done with one item, where the working copy counts, as for every
 * kind but scripts. A file is never deleted unless the person deleted its
 * item, and one this Offlane can't use is never written over or deleted.
 */
export function decideItem(
  working: WorkingItem,
  support: SupportItem,
): ItemAction {
  if (support === 'newer') return 'leave';
  switch (working) {
    case 'deleted':
      return support === 'absent' ? 'none' : 'delete';
    case 'present':
      return support === 'same' ? 'none' : 'write';
    case 'absent':
      if (support === 'absent') return 'none';
      return support === 'damaged' ? 'leave' : 'take-in';
  }
}

/**
 * What is done with one script, where the folder is what counts: a script
 * added, changed or deleted there is so in Offlane at once. One deleted in
 * Offlane is deleted from the folder; one the working copy has that isn't
 * in the folder any more is dropped, as the folder held its only copy.
 */
export function decideScript(
  working: WorkingItem,
  support: SupportItem,
): ItemAction {
  if (support === 'newer') return 'leave';
  if (working === 'deleted') return support === 'absent' ? 'none' : 'delete';
  if (working === 'absent') {
    if (support === 'absent') return 'none';
    return support === 'damaged' ? 'leave' : 'take-in';
  }
  switch (support) {
    case 'same':
      return 'none';
    case 'differs':
      return 'take-in';
    case 'absent':
      return 'drop';
    case 'damaged':
      // A script is the person's own text, so one that can't be read is
      // kept out of Offlane and left for them, never written over.
      return 'drop';
  }
}

/** One kind's items on both sides, by id. */
export interface KindSides {
  /** The ids the working copy has. */
  working: ReadonlySet<string>;
  /** The ids the person deleted in Offlane and that may still be in the
   *  folder: a note kept on this Mac until each is done. */
  deleted: ReadonlySet<string>;
  /** Each file in the folder, by id, against the working copy. */
  support: ReadonlyMap<string, Exclude<SupportItem, 'absent'>>;
}

/**
 * What is done with each item of one kind, by id, leaving out those with
 * nothing to do. `scripts` is true for a kind whose only copy is in the
 * folder. An id both in the working copy and noted as deleted is taken as
 * present, as it was made again since.
 */
export function planKind(
  sides: KindSides,
  scripts = false,
): Map<string, ItemAction> {
  const decide = scripts ? decideScript : decideItem;
  const plan = new Map<string, ItemAction>();
  const ids = new Set([
    ...sides.working,
    ...sides.deleted,
    ...sides.support.keys(),
  ]);
  for (const id of ids) {
    const working: WorkingItem = sides.working.has(id)
      ? 'present'
      : sides.deleted.has(id)
        ? 'deleted'
        : 'absent';
    const action = decide(working, sides.support.get(id) ?? 'absent');
    if (action !== 'none') plan.set(id, action);
  }
  return plan;
}
