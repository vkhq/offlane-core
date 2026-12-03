// SPDX-License-Identifier: GPL-3.0-or-later
import { choiceId, choicesFrom, defineLaunch } from '../../launch';
import { options } from './options';

// One row a width, 1920 px and 1280 px first. A picture is never made
// wider, so only a width narrower than it is offered.
export default defineLaunch({
  kind: 'choice',
  action: 'Resize',
  words: { doing: 'Resizing', done: 'Resized' },
  choices: choicesFrom(
    options.width.options,
    { first: ['1920 px', '1280 px'] },
    (width) => ({
      id: choiceId(width),
      title: `Resize to ${width}`,
      values: { width },
      pointless: (facts) =>
        facts.width && facts.width <= Number.parseInt(width, 10)
          ? `Already ${width} wide or narrower`
          : null,
    }),
  ),
});
