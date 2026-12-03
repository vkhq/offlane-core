// SPDX-License-Identifier: GPL-3.0-or-later
import {
  type CutoutValues,
  cutoutProblem,
} from '../../../shared/images/cutout';
import { defineLaunch } from '../../launch';

// A picture is enough: its subject is cut out onto the background and in
// the format used last, a transparent PNG until another is chosen. Its
// page, with the preview, is ⌘↵ away.
export default defineLaunch({
  kind: 'instant',
  action: 'Remove Background',
  words: {
    doing: 'Removing the background from',
    done: 'Removed the background from',
  },
  remember: ['background', 'crop', 'format'],
  // A colour of its own isn't kept, so it is chosen on the page; and a
  // JPEG with nothing behind the subject can't be made. Either gives way
  // to the defaults.
  runnable: (values) =>
    values.background !== 'Colour…' &&
    cutoutProblem(values as CutoutValues) === null,
  // "transparent, PNG"; "white, JPEG, cropped".
  detail: ({ background, format, crop }) =>
    [
      String(background).toLowerCase(),
      String(format),
      crop === true && 'cropped',
    ]
      .filter(Boolean)
      .join(', '),
});
