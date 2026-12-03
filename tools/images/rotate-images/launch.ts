// SPDX-License-Identifier: GPL-3.0-or-later
import { choiceId, choicesFrom, defineLaunch } from '../../launch';
import { options } from './options';

// One row a turn: turning by its default, unasked, is no one's wish.
export default defineLaunch({
  kind: 'choice',
  action: 'Rotate',
  words: { doing: 'Rotating', done: 'Rotated' },
  choices: choicesFrom(options.rotate.options, {}, (turn) => ({
    id: choiceId(turn),
    title: `Rotate ${turn}`,
    values: { rotate: turn },
  })),
});
