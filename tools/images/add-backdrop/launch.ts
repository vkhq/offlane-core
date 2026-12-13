// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// The look last chosen goes, so a set of pictures gets the same one.
export default defineLaunch({
  kind: 'instant',
  action: 'Add Backdrop',
  words: { doing: 'Adding a backdrop to', done: 'Added a backdrop to' },
  // A colour of one's own isn't kept between runs, as no colour is.
  remember: ['backdrop', 'shape', 'space', 'corners', 'shadow'],
  detail: (values) =>
    typeof values.backdrop === 'string' && values.backdrop !== 'Colour…'
      ? `${values.backdrop}, ${String(values.shape)}`
      : String(values.shape),
});
