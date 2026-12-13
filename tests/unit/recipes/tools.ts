// SPDX-License-Identifier: GPL-3.0-or-later
// The tools recipes are checked against in tests: every tool in tools/, as
// the catalogue lists it, with its own options, as the core would have
// them.
import type { RecipeTool, RecipeTools } from '../../../shared/recipes/check';
import { catalog } from '../../../shared/tools/catalog';

const listed = new Map<string, RecipeTool>(
  catalog.flatMap(({ manifest, options }): [string, RecipeTool][] =>
    options
      ? [
          [
            manifest.id,
            {
              id: manifest.id,
              name: manifest.name,
              accepts: manifest.accepts ?? [],
              ...(manifest.readsText && { readsText: true }),
              options,
            },
          ],
        ]
      : [],
  ),
);

/** Every tool, as the core runs them. */
export const realTools: RecipeTools = (id) => listed.get(id);

/** The tools, less those named: as a version without them would be. */
export const toolsWithout =
  (...gone: string[]): RecipeTools =>
  (id) =>
    gone.includes(id) ? undefined : listed.get(id);
