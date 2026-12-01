// SPDX-License-Identifier: GPL-3.0-or-later
import { choiceId, choicesFrom, defineLaunch, reencodes } from '../../launch';
import { options } from './options';

// One row a turn. None, its default, would change nothing, so there is no
// row without a choice.
export default defineLaunch({
  kind: 'choice',
  action: 'Rotate',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
  words: { doing: 'Rotating', done: 'Rotated' },
  choices: choicesFrom(options.rotate.options, { leave: ['None'] }, (turn) => ({
    id: choiceId(turn),
    title: `Rotate ${turn}`,
    values: { rotate: turn },
  })),
});
