// SPDX-License-Identifier: GPL-3.0-or-later
// The recipes the person keeps, in the launcher's encrypted database (see
// launcher/db.ts): each sealed whole, as its name, tools and folder say
// what they work on. Every recipe going in is checked as untrusted, from a
// page, a file or a backup alike, and every one read back is checked again
// against the tools as they are now, so one that no longer fits says which
// step and why.
//
// No Electron import, so unit tests load it.
import { randomBytes } from 'node:crypto';

import {
  checkRecipe,
  importRecipe,
  readRecipe,
  recipeFile,
  type RecipeTools,
} from '../../shared/recipes/check';
import {
  isRecipeId,
  MAX_RECIPE_BYTES,
  MAX_RECIPES,
  type Recipe,
  type RecipeProblem,
  type RecipeSummary,
} from '../../shared/recipes/types';
import {
  changeCount,
  countChange,
  deleteThrough,
  type FolderTold,
  tellChanged,
} from '../folder/joining';
import type { LauncherDatabase } from '../launcher/database';
import type { LauncherDb } from '../launcher/db';

/** Its name as a user of the database. */
const USER = 'recipes';

export const RECIPE_MISSING = 'That recipe isn’t there any more';
const UNREADABLE =
  'Recipes couldn’t be decrypted. They may be damaged, or their key replaced. Settings › Launcher can reset them.';

/** Why a recipe was refused, with the step it is about. */
export class RecipeError extends Error {
  constructor(readonly problem: RecipeProblem) {
    super(problem.message);
    this.name = 'RecipeError';
  }
}

/** A recipe as it is held: its row's plain columns and what was sealed. */
interface Entry {
  recipe: Recipe;
  created: number;
  updated: number;
  used: number;
}

/** What restoring recipes from a backup came to. */
export interface RecipeRestore {
  added: number;
  replaced: number;
  same: number;
  kept: number;
  leftOut: number;
  /** Those that weren't sound, and so weren't restored. */
  refused: number;
}

/** What changed: `erased` when every recipe went with the database. */
export interface RecipeChange {
  erased: boolean;
}

export interface RecipeStoreDeps {
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state' | 'onErase'>;
  /** The tools this core runs, which each recipe is checked against. */
  tools: RecipeTools;
  now?: () => number;
}

const newId = () => randomBytes(16).toString('hex');

export class RecipeStore {
  private db: LauncherDb | null = null;
  private readonly entries = new Map<string, Entry>();
  /** Recipes taken in from the Offlane folder and not yet put in place
   *  with the rest: for each, what is shown meanwhile, or null for none. */
  private readonly unshown = new Map<string, Entry | null>();
  private problem: string | null = null;
  private opening: Promise<LauncherDb | null> | null = null;
  /** Told when the recipes kept, or how much each was used, change. */
  private readonly listeners = new Set<(change: RecipeChange) => void>();
  /** Told of each change and deletion, while an Offlane folder is used. */
  private folder: FolderTold | null = null;

  constructor(private readonly deps: RecipeStoreDeps) {
    // Erased with everything else in the database: nothing read is kept.
    deps.database.onErase(() => {
      this.drop();
      this.changed({ erased: true });
    });
  }

  /** Calls `listener` whenever recipes are kept, deleted, restored or
   *  run, or erased with the database; what it returns stops that. An
   *  erase says so, as the database is closing and can't be read then. */
  onChange(listener: (change: RecipeChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(change: RecipeChange = { erased: false }): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch (error) {
        console.error('[recipes] A change wasn’t told:', error);
      }
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Lets go of the database and forgets what was read. */
  stop(): void {
    if (this.db) this.deps.database.release(USER);
    this.drop();
  }

  private drop(): void {
    this.db = null;
    this.entries.clear();
    this.unshown.clear();
    this.problem = null;
  }

  /**
   * The database, open with every recipe read; made only with `create`.
   * Null where there is none and none is to be made. Throws where it
   * can't be read, saying why.
   */
  private async ready(
    create: boolean,
    again = false,
  ): Promise<LauncherDb | null> {
    if (this.db) return this.db;
    if (this.problem) throw new Error(this.problem);
    const db = await (this.opening ??= this.load(create).finally(() => {
      this.opening = null;
    }));
    if (db) return db;
    if (this.problem) throw new Error(this.problem);
    const status = this.deps.database.state();
    if (status.state === 'failed') {
      throw new Error(`${status.message} Settings › Launcher can reset it.`);
    }
    if (create && !again) return this.ready(true, true);
    return null;
  }

  private async load(create: boolean): Promise<LauncherDb | null> {
    const db = await this.deps.database.open(USER, { create });
    if (!db) return null;
    const entries: Entry[] = [];
    try {
      const rows = db.sql
        .prepare('SELECT id, body, created, updated, used FROM recipe')
        .all() as {
        id: string;
        body: Uint8Array;
        created: number;
        updated: number;
        used: number;
      }[];
      for (const row of rows) {
        const text = db.unseal(row.body).toString();
        // Read as untrusted as anything else: a row whose shape is wrong is
        // left in the database, but not offered.
        const read = readRecipe(JSON.parse(text));
        if (!read.ok || read.recipe.id !== row.id) continue;
        entries.push({
          recipe: read.recipe,
          created: row.created,
          updated: row.updated,
          used: row.used,
        });
      }
    } catch (error) {
      console.error('[recipes] Recipes couldn’t be decrypted:', error);
      this.deps.database.release(USER);
      this.problem = UNREADABLE;
      return null;
    }
    this.entries.clear();
    this.unshown.clear();
    for (const entry of entries) this.entries.set(entry.recipe.id, entry);
    this.db = db;
    return db;
  }

  /** A recipe checked against the tools now: as it is to run, or why it
   *  can't. */
  private checked(recipe: Recipe) {
    return checkRecipe(recipe, this.deps.tools);
  }

  private summaryOf({ recipe, updated, used }: Entry): RecipeSummary {
    const checked = this.checked(recipe);
    const now = checked.ok ? checked.recipe : recipe;
    return {
      id: recipe.id,
      name: recipe.name,
      ...(recipe.icon && { icon: recipe.icon }),
      accepts: [...now.accepts],
      tools: recipe.steps.map(({ toolId }) => toolId),
      used,
      updated,
      problem: checked.ok ? null : checked.problem,
    };
  }

  // ---- Reading

  /** Every recipe, most used first, then by name. */
  async list(): Promise<RecipeSummary[]> {
    await this.ready(false);
    return this.shown()
      .map((entry) => this.summaryOf(entry))
      .sort((a, b) => b.used - a.used || a.name.localeCompare(b.name));
  }

  /** One recipe whole, and why it can't run now, if it can't. */
  async get(
    id: string,
  ): Promise<{ recipe: Recipe; problem: RecipeProblem | null }> {
    await this.ready(false);
    const entry = this.need(id);
    const checked = this.checked(entry.recipe);
    return checked.ok
      ? { recipe: checked.recipe, problem: null }
      : { recipe: entry.recipe, problem: checked.problem };
  }

  /** One recipe as it is to run now: checked again, as a tool's options
   *  may have changed since it was kept. Throws why it can't. */
  async runnable(id: string): Promise<Recipe> {
    await this.ready(false);
    const checked = this.checked(this.need(id).recipe);
    if (!checked.ok) throw new RecipeError(checked.problem);
    return checked.recipe;
  }

  /** Every recipe whole, for a backup. */
  async all(): Promise<Recipe[]> {
    await this.ready(false);
    return [...this.entries.values()].map(({ recipe }) => recipe);
  }

  /** One recipe as the person sees it now. */
  private need(id: string): Entry {
    if (!isRecipeId(id)) throw new Error(RECIPE_MISSING);
    const entry = this.unshown.has(id)
      ? this.unshown.get(id)
      : this.entries.get(id);
    if (!entry) throw new Error(RECIPE_MISSING);
    return entry;
  }

  /** Every recipe as the person sees it now: one taken in from the folder
   *  shows once everything taken in is put in place at once. */
  private shown(): Entry[] {
    const shown: Entry[] = [];
    for (const [id, entry] of this.entries) {
      const seen = this.unshown.has(id) ? this.unshown.get(id) : entry;
      if (seen) shown.push(seen);
    }
    return shown;
  }

  // ---- Changing

  /** A recipe being made, checked as `save` checks it, without keeping
   *  it; throws a RecipeError naming the step where it isn't sound. */
  check(raw: unknown): Recipe {
    const read = readRecipe(raw);
    if (!read.ok) throw new RecipeError(read.problem);
    const checked = this.checked(read.recipe);
    if (!checked.ok) throw new RecipeError(checked.problem);
    return checked.recipe;
  }

  /**
   * Checks a recipe and keeps it: a new one if it has no id, else in place
   * of the one with its id, which must be here. Throws a RecipeError for
   * one that isn't sound, naming the step.
   */
  async save(raw: unknown): Promise<Recipe> {
    const read = readRecipe(raw);
    if (!read.ok) throw new RecipeError(read.problem);
    const db = await this.ready(true);
    if (!db) throw new Error('Recipes couldn’t be opened. Try again.');
    const given = read.recipe.id;
    if (given) this.need(given);
    else if (this.entries.size >= MAX_RECIPES) {
      throw new Error(
        `There can be ${MAX_RECIPES.toLocaleString('en-GB')} recipes at most`,
      );
    }
    const checked = this.checked({ ...read.recipe, id: given || newId() });
    if (!checked.ok) throw new RecipeError(checked.problem);
    const { recipe } = checked;
    const body = JSON.stringify(recipe);
    if (Buffer.byteLength(body) > MAX_RECIPE_BYTES) {
      throw new Error('That recipe is too large to keep');
    }
    const now = this.now();
    const before = this.entries.get(recipe.id);
    db.transaction(() => {
      if (before) {
        db.sql
          .prepare('UPDATE recipe SET body = ?, updated = ? WHERE id = ?')
          .run(db.seal(body), now, recipe.id);
      } else {
        db.sql
          .prepare(
            'INSERT INTO recipe (id, body, created, updated) VALUES (?, ?, ?, ?)',
          )
          .run(recipe.id, db.seal(body), now, now);
      }
      countChange(db.sql, 'recipe');
    });
    this.entries.set(recipe.id, {
      recipe,
      created: before?.created ?? now,
      updated: now,
      used: before?.used ?? 0,
    });
    // The person's own change shows at once.
    this.unshown.delete(recipe.id);
    this.changed();
    tellChanged(this.folder, 'recipe', [recipe.id]);
    return recipe;
  }

  /** Deletes a recipe for good: through the Offlane folder, while one is
   *  used. What the person should be told, if anything. */
  async remove(id: string): Promise<string | null> {
    const db = await this.ready(false);
    this.need(id);
    if (!db) throw new Error(RECIPE_MISSING);
    return deleteThrough(this.folder, 'recipe', id, () =>
      this.folderRemove(id),
    );
  }

  /** Notes that a recipe was run, for the order it is offered in. One
   *  deleted meanwhile is no matter. */
  async noteUsed(id: string): Promise<void> {
    const db = await this.ready(false);
    const entry = isRecipeId(id) ? this.entries.get(id) : undefined;
    if (!db || !entry) return;
    db.sql.prepare('UPDATE recipe SET used = used + 1 WHERE id = ?').run(id);
    entry.used += 1;
    this.changed();
  }

  // ---- Files

  /**
   * A recipe from a file's text, to show before it is kept: checked as
   * untrusted, with a new id, and any folder it named dropped. Kept only
   * once the person saves it. Throws why it can't be used.
   */
  preview(text: string): { recipe: Recipe; dropped: boolean } {
    if (Buffer.byteLength(text) > MAX_RECIPE_BYTES) {
      throw new Error('That file is too large to be a recipe');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error('That file isn’t a recipe');
    }
    const imported = importRecipe(raw, this.deps.tools, '');
    if (!imported.ok) throw new RecipeError(imported.problem);
    return { recipe: imported.recipe, dropped: imported.dropped };
  }

  /** A recipe as a file holds it, and the name to give the file. */
  async exported(id: string): Promise<{ name: string; text: string }> {
    await this.ready(false);
    const { recipe } = this.need(id);
    return {
      name: recipe.name,
      text: `${JSON.stringify(recipeFile(recipe), null, 2)}\n`,
    };
  }

  /**
   * Restores recipes from a backup, each checked as untrusted, any folder
   * it saved in dropped: one whose id is here already stays as it is
   * (`keep`) or takes the backup's (`replace`); one that isn't sound, or
   * past the most kept, is left out.
   */
  async restore(
    recipes: readonly unknown[],
    choice: 'keep' | 'replace',
  ): Promise<RecipeRestore> {
    const said: RecipeRestore = {
      added: 0,
      replaced: 0,
      same: 0,
      kept: 0,
      leftOut: 0,
      refused: 0,
    };
    if (recipes.length === 0) return said;
    const db = await this.ready(true);
    if (!db) throw new Error('Recipes couldn’t be opened. Try again.');
    const now = this.now();
    const changed: string[] = [];
    for (const raw of recipes) {
      const read = readRecipe(raw);
      // A folder is this Mac's own, as the save folder is: a backup never
      // chooses where things are written, so its results go where Settings
      // says.
      const here =
        read.ok && typeof read.recipe.end.save === 'object'
          ? {
              ...read.recipe,
              end: { ...read.recipe.end, save: 'settings' as const },
            }
          : read.ok
            ? read.recipe
            : null;
      const checked = here?.id ? this.checked(here) : null;
      if (!checked?.ok) {
        said.refused += 1;
        continue;
      }
      const { recipe } = checked;
      const body = JSON.stringify(recipe);
      if (Buffer.byteLength(body) > MAX_RECIPE_BYTES) {
        said.refused += 1;
        continue;
      }
      const kept = this.entries.get(recipe.id);
      if (kept) {
        if (JSON.stringify(kept.recipe) === body) said.same += 1;
        else if (choice === 'keep') said.kept += 1;
        else {
          db.transaction(() => {
            db.sql
              .prepare('UPDATE recipe SET body = ?, updated = ? WHERE id = ?')
              .run(db.seal(body), now, recipe.id);
            countChange(db.sql, 'recipe');
          });
          changed.push(recipe.id);
          this.entries.set(recipe.id, { ...kept, recipe, updated: now });
          this.unshown.delete(recipe.id);
          said.replaced += 1;
        }
        continue;
      }
      if (this.entries.size >= MAX_RECIPES) {
        said.leftOut += 1;
        continue;
      }
      db.transaction(() => {
        db.sql
          .prepare(
            'INSERT INTO recipe (id, body, created, updated) VALUES (?, ?, ?, ?)',
          )
          .run(recipe.id, db.seal(body), now, now);
        countChange(db.sql, 'recipe');
      });
      changed.push(recipe.id);
      this.entries.set(recipe.id, {
        recipe,
        created: now,
        updated: now,
        used: 0,
      });
      said.added += 1;
    }
    if (said.added + said.replaced > 0) this.changed();
    tellChanged(this.folder, 'recipe', changed);
    return said;
  }

  // ---- The Offlane folder

  /** Tells `told` of each change and deletion from now on; null stops. */
  tellFolder(told: FolderTold | null): void {
    this.folder = told;
  }

  /** The ids of every recipe kept and readable here. */
  async folderIds(): Promise<string[]> {
    await this.ready(false);
    return [...this.entries.keys()];
  }

  /** How many changes were made to recipes here, kept with them. */
  async folderChanges(): Promise<number> {
    const db = await this.ready(false);
    return db ? changeCount(db.sql, 'recipe') : 0;
  }

  /** One recipe as it is kept, when it was made, and when it last changed;
   *  null where it isn't here. */
  async folderRead(
    id: string,
  ): Promise<{ recipe: Recipe; created: number; changed: number } | null> {
    await this.ready(false);
    const entry = isRecipeId(id) ? this.entries.get(id) : undefined;
    return entry
      ? { recipe: entry.recipe, created: entry.created, changed: entry.updated }
      : null;
  }

  /**
   * Keeps a recipe taken in from the Offlane folder, checked already
   * against the tools here, in place of the one with its id if there is
   * one; its use count stays. Not counted as a change made here.
   */
  async folderTakeIn(
    recipe: Recipe,
    created: number,
    changed: number,
  ): Promise<void> {
    const db = await this.ready(true);
    if (!db) throw new Error('Recipes couldn’t be opened.');
    const body = JSON.stringify(recipe);
    if (Buffer.byteLength(body) > MAX_RECIPE_BYTES) {
      throw new Error('That recipe is too large to keep');
    }
    const before = this.entries.get(recipe.id);
    if (before) {
      db.sql
        .prepare('UPDATE recipe SET body = ?, updated = ? WHERE id = ?')
        .run(db.seal(body), changed, recipe.id);
    } else {
      if (this.entries.size >= MAX_RECIPES) {
        throw new Error(
          `There can be ${MAX_RECIPES.toLocaleString('en-GB')} recipes at most`,
        );
      }
      db.sql
        .prepare(
          'INSERT INTO recipe (id, body, created, updated) VALUES (?, ?, ?, ?)',
        )
        .run(recipe.id, db.seal(body), created || changed, changed);
    }
    this.entries.set(recipe.id, {
      recipe,
      created: before?.created ?? (created || changed),
      updated: changed,
      used: before?.used ?? 0,
    });
    // Shown at the swap, with everything else taken in; until then, as it
    // was before the first of them.
    if (!this.unshown.has(recipe.id)) {
      this.unshown.set(recipe.id, before ?? null);
    }
  }

  /** Deletes a recipe here; one that isn't here is no matter. Counted as a
   *  change. */
  async folderRemove(id: string): Promise<void> {
    const db = await this.ready(false);
    if (!db || !isRecipeId(id)) return;
    db.transaction(() => {
      const gone = db.sql.prepare('DELETE FROM recipe WHERE id = ?').run(id);
      if (Number(gone.changes) > 0) countChange(db.sql, 'recipe');
    });
    this.unshown.delete(id);
    if (this.entries.delete(id)) this.changed();
  }

  /** Whether a recipe is here. */
  async folderHas(id: string): Promise<boolean> {
    await this.ready(false);
    return this.entries.has(id);
  }

  /** Shows the recipes taken in that are put in place now, every one for
   *  null, at once, and tells those listening. */
  folderShown(ids: ReadonlySet<string> | null): void {
    let shown = false;
    for (const id of ids ?? [...this.unshown.keys()]) {
      shown = this.unshown.delete(id) || shown;
    }
    if (shown) this.changed();
  }
}
