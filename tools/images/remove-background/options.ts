import {
  BACKGROUNDS,
  CUTOUT_FORMATS,
  FIRST_COLOUR,
} from '../../../shared/images/cutout';
import {
  colour,
  defineOptions,
  engine,
  select,
  shownWhen,
  toggle,
} from '../../options';

export const options = defineOptions({
  // macOS's own, or one downloaded; first in the bar.
  engine: engine('subject'),
  background: {
    ...select('Background', BACKGROUNDS),
    // "Transparent background"; a colour is said by its own option.
    summary: (value: string) =>
      value === 'Colour…' ? null : `${value} background`,
  },
  // Chosen with the system's colour picker, once Colour… is.
  colour: shownWhen(colour('Colour', FIRST_COLOUR), 'background', ['Colour…']),
  crop: toggle('Crop to Subject'),
  // JPEG only with a background: it can't be see-through.
  format: select('Format', CUTOUT_FORMATS),
});
