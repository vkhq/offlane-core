// SPDX-License-Identifier: GPL-3.0-or-later
// The word a caller is told for why a run's results aren't saved beside an
// input, taken from the queue's or the recipe runner's own reason. Kept
// apart from the methods so that every answer of where a run will save,
// the tools', the recipes' and the launcher's, words it the same way. No
// Electron import.
import path from 'node:path';

import { keptWhy, type SaveWhy } from '../../shared/saveTargets';
import type { RecipeSavedAway } from '../recipes/runner';
import type { SavesTo } from './queue';

/**
 * The word a caller is given for why results aren't saved beside an input:
 * the queue's or the runner's own, but a file kept for a moment or in a
 * folder Offlane clears is named for what it is, by its kind.
 */
export function saveWhyOf(
  why: SavesTo['why'] | RecipeSavedAway | undefined,
  input: string,
): SaveWhy | undefined {
  switch (why) {
    case 'temporary':
      return keptWhy(path.basename(input), 'pasted');
    case 'cleared':
      return keptWhy(path.basename(input), 'capture');
    default:
      return why;
  }
}
