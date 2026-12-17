// SPDX-License-Identifier: GPL-3.0-or-later
// The word a caller is told for why a run's results aren't saved beside an
// input, taken from the queue's or the recipe runner's own reason. Kept
// apart from the methods so that every answer of where a run will save,
// the tools', the recipes' and the launcher's, words it the same way, and a
// finished run words where each result went the same way again. No
// Electron import.
import path from 'node:path';

import {
  keptWhy,
  type SavedPlace,
  type SaveTo,
  type SaveWhy,
} from '../../shared/saveTargets';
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

/**
 * Where the results made from `input` go and why, in a caller's words: the
 * one answer given before a run, for each input, and after it, for each
 * result, so the two always agree. `download` says the input is a file a
 * download saved: one in the save folder already has its results there.
 */
export function savedPlaceOf<To extends SaveTo>(
  { to, why }: { to: To; why?: SavesTo['why'] | RecipeSavedAway },
  input: string,
  { download = false }: { download?: boolean } = {},
): SavedPlace<To> {
  const said =
    saveWhyOf(why, input) ??
    (download && to === 'download-folder' ? 'download' : undefined);
  return { savedTo: to, ...(said && { savedWhy: said }) };
}
