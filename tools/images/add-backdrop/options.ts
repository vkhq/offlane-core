// SPDX-License-Identifier: GPL-3.0-or-later
import {
  BACKDROP_CORNERS,
  BACKDROP_FILLS,
  BACKDROP_OWN_COLOUR,
  BACKDROP_SHADOWS,
  BACKDROP_SHAPES,
  BACKDROP_SPACES,
  colour,
  defineOptions,
  select,
  shownWhen,
} from '../../options';

export const options = defineOptions({
  backdrop: select('Backdrop', BACKDROP_FILLS, 'Sky'),
  // Chosen with the system's colour picker, once Colour… is.
  colour: shownWhen(colour('Colour', '#ffffff'), 'backdrop', [
    BACKDROP_OWN_COLOUR,
  ]),
  shape: select('Shape', BACKDROP_SHAPES),
  space: select('Space', BACKDROP_SPACES, 'Medium'),
  corners: select('Corners', BACKDROP_CORNERS, 'Medium'),
  shadow: select('Shadow', BACKDROP_SHADOWS, 'Soft'),
});
