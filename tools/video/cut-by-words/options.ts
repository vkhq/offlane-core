// SPDX-License-Identifier: GPL-3.0-or-later
import { CUT_SUBTITLES, defineOptions, plan, select } from '../../options';

export const options = defineOptions({
  // What the page made of the transcript: the stretches to keep, and the
  // words put right (see shared/media/cutWords.ts). Never remembered, as
  // it belongs to the file it was made on.
  cuts: plan('Cuts'),
  // Saved beside the cut file, timed to match it.
  subtitles: select('Subtitles', [...CUT_SUBTITLES], 'SRT'),
});
