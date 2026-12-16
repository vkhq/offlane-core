// SPDX-License-Identifier: GPL-3.0-or-later
// Folder rules as they join the Offlane folder: each rule itself is a
// locked file of its own there, written by the folder's one owner, with its
// folders as places. What it has seen and done stays on its Mac. One taken
// in arrives off, and must watch a folder here that a rule may watch: it can
// move files to the Trash, and the folders here aren't another Mac's.
//
// No Electron import, so unit tests load it.
import { checkRuleItem, ruleFields } from '../../shared/folder/lockedItems';
import type { PlaceRoots } from '../../shared/folder/places';
import type { ListedKind } from '../folder/inStep';
import { type FolderTold, WorkingIds } from '../folder/joining';
import type { FolderRules } from './watcher';

type Kept = Pick<
  FolderRules,
  | 'folderIds'
  | 'folderRead'
  | 'folderTakeIn'
  | 'folderRemove'
  | 'folderShown'
  | 'tellFolder'
>;

export interface RulesKindDeps {
  /** Where the home folder and the Offlane folder are now. */
  roots: () => PlaceRoots;
}

/** Folder rules as a kind of the Offlane folder. They are few, so they
 *  count no changes and are compared at every start; their list is the
 *  rules held, which list one taken in once everything taken in is put
 *  in place, at once. */
export function rulesKind(rules: Kept, deps: RulesKindDeps): ListedKind {
  return {
    kind: 'rule',
    list: () => rules.folderIds(),
    async read(id) {
      const read = await rules.folderRead(id);
      if (!read) return null;
      // A folder that can't be saved as a place isn't saved: the rule
      // stays on this Mac only, rather than be written wrong.
      const value = ruleFields(read.rule, deps.roots());
      return value && { value, changed: read.changed };
    },
    check(id, value) {
      return checkRuleItem(id, value, deps.roots())?.fields ?? null;
    },
    async takeIn(id, value, changed) {
      const item = checkRuleItem(id, value, deps.roots());
      if (!item) throw new Error('Not a folder rule');
      await rules.folderTakeIn(item.rule, changed);
    },
    remove: (id) => rules.folderRemove(id),
    search: new WorkingIds({
      list: () => rules.folderIds(),
      has: async (id) => (await rules.folderRead(id)) !== null,
      shown: (ids) => rules.folderShown(ids),
    }),
  };
}

/** Joins folder rules to the folder through `inStep`, and has them tell it
 *  of each change and deletion from then on. */
export function joinRules(
  inStep: FolderTold & { join(part: ListedKind): void },
  rules: Kept,
  deps: RulesKindDeps,
): void {
  inStep.join(rulesKind(rules, deps));
  rules.tellFolder(inStep);
}
