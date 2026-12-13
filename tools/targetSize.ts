// SPDX-License-Identifier: GPL-3.0-or-later
// The Fit Under choice Compress Images and Compress Video share: a size
// offered or one typed, and the slider it replaces while a size is aimed
// at. Pure, like options.ts, which tools reach it through, so the pages,
// the handlers and the tests all load it.
import { quality, select, shownWhen, text } from '../shared/tools';
import {
  FIT_CHOICES,
  FIT_NONE,
  FIT_TYPED,
  fitTarget,
  fitWords,
} from '../shared/targetSize';

export {
  alreadyUnder,
  cannotFit,
  cannotFitPicture,
  fitTarget,
  fitVideo,
  fitWords,
  missedFit,
  nextPictureTry,
  retryRate,
  VIDEO_TRIES,
  type PictureTried,
} from '../shared/targetSize';

/**
 * The options a compress tool adds for fitting under a size: Quality,
 * shown only while no size is aimed at, as the size decides it then; Fit
 * Under; and the size typed for Other Size.
 */
export const fitOptions = () => ({
  quality: shownWhen(quality(), 'fit', [FIT_NONE]),
  fit: {
    ...select('Fit Under', [...FIT_CHOICES], FIT_NONE),
    // None says nothing, and Other Size leaves it to the size typed.
    summary: (value: string) =>
      value === FIT_NONE || value === FIT_TYPED ? null : `Under ${value}`,
  },
  size: {
    ...shownWhen(text('Size', '', '20 MB'), 'fit', [FIT_TYPED]),
    summary: (value: string) => (value ? `Under ${value}` : null),
  },
});

/** How a run's choices are said beside the tool: "quality 80", or "under
 *  25 MB" while a size is aimed at. */
export function fitDetail(values: Record<string, unknown>): string {
  const target = fitTarget(values.fit, values.size);
  if (target.ok && target.bytes !== null) {
    return `under ${fitWords(target.bytes)}`;
  }
  return `quality ${String(values.quality)}`;
}
