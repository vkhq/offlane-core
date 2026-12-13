// SPDX-License-Identifier: GPL-3.0-or-later
// Kept recipes in the launcher: found by name like any other item, pinned,
// given a hotkey, a short name or a link, and offered for files held, the
// most used first. ↵ runs one on the files held; with none, on Finder's
// selection, where the person lets Offlane use it; or else it asks for
// files. What a recipe asks at each run is filled in in the launcher's own
// form first. A run shows as one card, as any run from the launcher does.
//
// The recipes themselves are the store's: what is listed here is only a
// copy of their summaries, read again whenever the store says they changed.
// No Electron import, so unit tests load it.
import path from 'node:path';

import type { FileKind } from '../../../shared/fileKinds';
import { displayName, selectionLabel } from '../../../shared/launcher/held';
import type { PinState } from '../../../shared/launcher/pins';
import { type RankContext, rankScored } from '../../../shared/launcher/rank';
import type { CheckedRun } from '../../../shared/launcher/commands';
import { FRECENCY_HALF_LIFE, valueAt } from '../../../shared/launcher/frecency';
import type { RunResult, ScoredItem } from '../../../shared/launcher/types';
import type { RecipeTools } from '../../../shared/recipes/check';
import {
  askedValues,
  askFields,
  asksAtRun,
  filesProblem,
  HELD_RECIPES,
  recipeFilesFrom,
  recipeIdOfItem,
  recipeItem,
  recipeItemId,
  recipesForFiles,
  RUN_RECIPE,
  stepsText,
} from '../../../shared/recipes/launcher';
import type {
  Recipe,
  RecipeSummary,
  Values,
} from '../../../shared/recipes/types';
import type { RecipeStore } from '../../recipes/store';
import type { Views } from '../views';

/** The most recipes listed for what is typed. */
export const MAX_RECIPE_ROWS = 8;

export interface RecipeRowsDeps {
  store: Pick<RecipeStore, 'list' | 'runnable' | 'noteUsed'>;
  /** The tools a recipe names, for their names and what is asked. */
  tools: RecipeTools;
  /** What use has taught the launcher, for ranking. */
  learnt: () => Omit<RankContext, 'now'>;
  /** What is pinned to the empty launcher, and what is never listed. */
  pins: () => PinState;
  /** The files held now, if any, with their kinds. */
  held: () => { paths: readonly string[]; kinds: readonly FileKind[] };
  /** Finder's selection, where the person lets Offlane use it; null
   *  where not, or where macOS refused. */
  finderSelection: () => Promise<readonly string[] | null>;
  /** Has the person choose files; none if they don't. */
  choose: () => Promise<readonly string[]>;
  /** What kind each file is, looked at where its name can't tell. */
  kindsOf: (paths: readonly string[]) => Promise<FileKind[]>;
  views: Pick<Views, 'pushForm'>;
  /** Starts a run with a card, as runs from the launcher show: its card's
   *  id. Throws why it can't start. */
  start: (
    recipe: Recipe,
    start: {
      paths: readonly string[];
      asked?: readonly (Values | undefined)[];
      label: string;
    },
  ) => string;
  /** The files held were used: they are let go of. */
  spent: () => void;
  /** Learns that an item was used, for ranking. */
  recordUse: (itemId: string) => void;
  /** Forgets what was learnt of an item that is gone, for ranking. */
  forget?: (itemId: string) => void;
  now?: () => number;
}

/** Said when the recipes couldn't be read: the launcher lists none. */
const LIST_FAILED = '[launcher] Recipes couldn’t be listed:';

export class RecipeRows {
  /** The recipes kept, as last read. */
  private summaries: RecipeSummary[] = [];
  /** Read again since the store last changed. */
  private reading: Promise<void> | null = null;
  private again = false;

  constructor(private readonly deps: RecipeRowsDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * Reads the recipes kept again: at start, and whenever the store says
   * they changed. One read at a time; asked again meanwhile, it reads once
   * more after. Never throws: what can't be read lists nothing.
   */
  refresh(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    this.reading = (async () => {
      do {
        this.again = false;
        try {
          const before = this.summaries;
          this.summaries = await this.deps.store.list();
          // What was learnt of one deleted is let go of with it. Only once
          // the list was read: one that can't be read now may be back.
          const now = new Set(this.summaries.map(({ id }) => id));
          for (const { id } of before) {
            if (!now.has(id)) this.deps.forget?.(recipeItemId(id));
          }
        } catch (error) {
          console.error(LIST_FAILED, error);
          this.summaries = [];
        }
      } while (this.again);
    })().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  /** Forgets every recipe read: the launcher's data was erased. */
  forget(): void {
    this.summaries = [];
  }

  private nameOf = (toolId: string) => this.deps.tools(toolId)?.name;

  private byItem(itemId: string): RecipeSummary | undefined {
    const id = recipeIdOfItem(itemId);
    return id === null
      ? undefined
      : this.summaries.find((summary) => summary.id === id);
  }

  /** Whether an item is a recipe kept now. Its id is random and stable,
   *  so a hotkey, a pin or a link may name it in any show. */
  has(itemId: string): boolean {
    return this.byItem(itemId) !== undefined;
  }

  /** A kept recipe's name, for its short name, hotkey and pin. */
  titleOf(itemId: string): string | null {
    return this.byItem(itemId)?.name ?? null;
  }

  /**
   * Recipes matching what is typed, ranked as the rest; with nothing
   * typed, only those pinned, for the Pinned section. One hidden from the
   * launcher is listed nowhere.
   */
  search(text: string): ScoredItem[] {
    const { pinned, hidden } = this.deps.pins();
    const items = this.summaries
      .map((summary) => recipeItem(summary, this.nameOf))
      .filter(({ id }) => !hidden.includes(id));
    if (!text.trim()) {
      return items
        .filter(({ id }) => pinned.includes(id))
        .map((item) => ({ item, score: 0 }));
    }
    return rankScored(
      text,
      items,
      { ...this.deps.learnt(), now: this.now() },
      MAX_RECIPE_ROWS,
    );
  }

  /**
   * The recipes offered for files of these kinds, held: those that can
   * run now and take them all, the most used first. Those past the first
   * few are found by typing (`typed`).
   */
  forFiles(
    kinds: readonly FileKind[],
  ): { id: string; name: string; detail: string; typed: boolean }[] {
    const { hidden } = this.deps.pins();
    const learnt = this.deps.learnt();
    const now = this.now();
    // What use has taught the launcher of each, as its search would rank
    // it with nothing typed.
    const score = (id: string) => {
      const entry = learnt.frecency[recipeItemId(id)];
      return entry ? valueAt(entry, now, FRECENCY_HALF_LIFE) : 0;
    };
    return recipesForFiles(
      this.summaries.filter(({ id }) => !hidden.includes(recipeItemId(id))),
      kinds,
      score,
    ).map((summary, at) => ({
      id: summary.id,
      name: summary.name,
      detail: stepsText(summary.tools, this.nameOf),
      typed: at >= HELD_RECIPES,
    }));
  }

  /**
   * Runs a recipe's item (↵, its hotkey or its link) on the files held, or
   * Finder's selection, or files the person chooses. What it asks at each
   * run is filled in first. Never on a file named by what started it.
   */
  async run(run: Pick<CheckedRun, 'itemId'>): Promise<RunResult> {
    const id = recipeIdOfItem(run.itemId);
    if (id === null || !this.has(run.itemId)) {
      throw new Error('That recipe isn’t there any more');
    }
    // Checked again as it is now: a tool may have changed since.
    const recipe = await this.deps.store.runnable(id);
    const held = this.deps.held();
    const from = recipeFilesFrom(
      held.paths,
      held.paths.length > 0 ? null : await this.deps.finderSelection(),
    );
    let paths: readonly string[];
    let kinds: readonly FileKind[];
    if (from.from === 'held') {
      paths = held.paths;
      kinds = held.kinds;
    } else {
      paths = from.from === 'finder' ? from.paths : await this.deps.choose();
      // Chose nothing: nothing to say.
      if (paths.length === 0) return { kind: 'done', hide: false };
      kinds = await this.deps.kindsOf(paths);
    }
    return this.runOn(recipe, [...paths], [...kinds], from.from === 'held');
  }

  /** Runs a kept recipe, by its id, on files main holds (a row offered for
   *  them) or found: checked again as it is now. */
  async runFiles(
    recipeId: string,
    paths: string[],
    kinds: FileKind[],
    held: boolean,
  ): Promise<RunResult> {
    if (!this.has(recipeItemId(recipeId))) {
      throw new Error('That recipe isn’t there any more');
    }
    const recipe = await this.deps.store.runnable(recipeId);
    return this.runOn(recipe, paths, kinds, held);
  }

  /**
   * Runs a recipe on files main holds or found, as a row offered for held
   * files does: asking first what it asks at each run.
   */
  private async runOn(
    recipe: Recipe,
    paths: string[],
    kinds: FileKind[],
    held: boolean,
  ): Promise<RunResult> {
    const names = paths.map((file) => path.basename(file));
    const problem = filesProblem(
      recipe,
      names.map((name, at) => ({ name: displayName(name), kind: kinds[at] })),
    );
    if (problem) return { kind: 'done', hide: false, toast: problem };
    const label = displayName(selectionLabel(names, kinds));
    const go = (asked?: (Values | undefined)[]): RunResult => {
      // Deleted while its form was open: it runs no more.
      if (!this.has(recipeItemId(recipe.id))) {
        throw new Error('That recipe isn’t there any more');
      }
      const job = this.deps.start(recipe, {
        paths,
        ...(asked && { asked }),
        label,
      });
      if (held) this.deps.spent();
      this.deps.recordUse(recipeItemId(recipe.id));
      this.deps.store
        .noteUsed(recipe.id)
        .catch((error) =>
          console.error('[launcher] A recipe’s use wasn’t noted:', error),
        );
      return { kind: 'done', hide: false, job };
    };
    if (!asksAtRun(recipe)) return go();
    const fields = askFields(recipe, this.deps.tools);
    return this.deps.views.pushForm(
      { type: 'form', title: recipe.name, fields, submit: RUN_RECIPE },
      (values) => {
        const read = askedValues(recipe, this.deps.tools, values);
        if (!read.ok) return { kind: 'errors', errors: read.errors };
        return go(read.asked);
      },
    );
  }
}
