// SPDX-License-Identifier: GPL-3.0-or-later
import { choiceId, choicesFrom, defineLaunch, reencodes } from '../../launch';
import { speeds } from './options';

// One row a speed, as its options name it: 1.5×, 2× and 0.5× first. 1×
// would change nothing.
export default defineLaunch({
  kind: 'choice',
  action: 'Change Speed',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
  words: { doing: 'Changing the speed of', done: 'Changed the speed of' },
  choices: choicesFrom(
    speeds,
    { first: ['1.5×', '2×', '0.5×'], leave: ['1×'] },
    (speed) => ({
      id: choiceId(speed),
      title: `${Number.parseFloat(speed) > 1 ? 'Speed Up' : 'Slow Down'} to ${speed}`,
      values: { speed },
    }),
  ),
});
