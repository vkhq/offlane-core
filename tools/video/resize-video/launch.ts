// SPDX-License-Identifier: GPL-3.0-or-later
import { choiceId, choicesFrom, defineLaunch, reencodes } from '../../launch';
import { presets } from './options';

/** A preset's long side: "1920 × 1080" → 1920. */
const longSide = (size: string) =>
  Math.max(...size.split(' × ').map((side) => Number(side)));

// One row a preset, 1920 × 1080 and 1280 × 720 first; a video is fitted
// inside it. Offered only to make a video smaller, on its long side, so a
// portrait one counts as much as a landscape one.
export default defineLaunch({
  kind: 'choice',
  action: 'Resize',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
  words: { doing: 'Resizing', done: 'Resized' },
  choices: choicesFrom(
    presets,
    { first: ['1920 × 1080', '1280 × 720'] },
    (size) => ({
      id: choiceId(size),
      title: `Resize to ${size}`,
      values: { size },
      pointless: ({ width, height }) =>
        width && height && Math.max(width, height) <= longSide(size)
          ? `Already ${size} or smaller`
          : null,
    }),
  ),
});
