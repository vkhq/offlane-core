// SPDX-License-Identifier: GPL-3.0-or-later
import { choiceId, choicesFrom, defineLaunch, reencodes } from '../../launch';
import { options } from './options';

/** The shape a preset names, width over height: "9:16 Vertical" → 0.5625. */
const ratioOf = (aspect: string) => {
  const [width, height] = aspect.split(' ')[0].split(':').map(Number);
  return width / height;
};

// One row a shape, with bars, as filling would need its part chosen: 9:16
// and 1:1 first. None does nothing, and Custom needs its size typed.
export default defineLaunch({
  kind: 'choice',
  action: 'Change Aspect Ratio',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
  words: { doing: 'Reshaping', done: 'Reshaped' },
  choices: choicesFrom(
    options.aspect.options,
    { first: ['9:16 Vertical', '1:1 Square'], leave: ['None', 'Custom'] },
    (aspect) => ({
      id: choiceId(aspect.split(' ')[0]),
      title: `Change to ${aspect.split(' ')[0]} with Bars`,
      values: { aspect, fit: 'Fit with Bars' },
      // What its shape is called: "1:1 Square" → square.
      words: aspect.split(' ').slice(1),
      pointless: ({ width, height }) =>
        width && height && Math.abs(width / height - ratioOf(aspect)) < 0.01
          ? `Already ${aspect.split(' ')[0]}`
          : null,
    }),
  ),
});
