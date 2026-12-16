// SPDX-License-Identifier: GPL-3.0-or-later
// Recipes as they join the Offlane folder: each is a locked file of its own
// there, written by the folder's one owner, with the folder it saves in as
// a place. One taken in is checked as untrusted, then against the tools
// here, as one read back from the database is; one that no longer fits is
// left in the folder as it is. What is read from the folder never chooses
// where results go: one taken in saves where Settings says.
//
// No Electron import, so unit tests load it.
import { checkRecipeItem, recipeFields } from '../../shared/folder/lockedItems';
import type { PlaceRoots } from '../../shared/folder/places';
import type { RecipeTools } from '../../shared/recipes/check';
import type { ListedKind } from '../folder/inStep';
import { type FolderTold, WorkingIds } from '../folder/joining';
import type { RecipeStore } from './store';

type Kept = Pick<
  RecipeStore,
  | 'folderIds'
  | 'folderChanges'
  | 'folderRead'
  | 'folderTakeIn'
  | 'folderRemove'
  | 'folderHas'
  | 'folderShown'
  | 'tellFolder'
>;

export interface RecipesKindDeps {
  /** The tools this core runs, which each recipe is checked against. */
  tools: RecipeTools;
  /** Where the home folder and the Offlane folder are now. */
  roots: () => PlaceRoots;
}

/** Recipes as a kind of the Offlane folder. Their list is the store's own,
 *  which shows a recipe taken in once everything taken in is put in
 *  place, at once. */
export function recipesKind(store: Kept, deps: RecipesKindDeps): ListedKind {
  return {
    kind: 'recipe',
    list: () => store.folderIds(),
    changes: () => store.folderChanges(),
    async read(id) {
      const read = await store.folderRead(id);
      return (
        read && {
          value: recipeFields(read.recipe, read.created, deps.roots()),
          changed: read.changed,
        }
      );
    },
    check(id, value) {
      const item = checkRecipeItem(id, value, deps.tools);
      return item && recipeFields(item.recipe, item.created, deps.roots());
    },
    async takeIn(id, value, changed) {
      const item = checkRecipeItem(id, value, deps.tools);
      if (!item) throw new Error('Not a recipe');
      await store.folderTakeIn(item.recipe, item.created, changed);
    },
    remove: (id) => store.folderRemove(id),
    search: new WorkingIds({
      list: () => store.folderIds(),
      has: (id) => store.folderHas(id),
      shown: (ids) => store.folderShown(ids),
    }),
  };
}

/** Joins recipes to the folder through `inStep`, and has them tell it of
 *  each change and deletion from then on. */
export function joinRecipes(
  inStep: FolderTold & { join(part: ListedKind): void },
  store: Kept,
  deps: RecipesKindDeps,
): void {
  inStep.join(recipesKind(store, deps));
  store.tellFolder(inStep);
}
