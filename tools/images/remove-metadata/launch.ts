// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// The file is enough: the details last chosen go, or all of them if none
// was.
export default defineLaunch({
  kind: 'instant',
  action: 'Remove Metadata',
  words: { doing: 'Removing metadata from', done: 'Removed metadata from' },
  remember: ['location', 'cameraDetails', 'dateTime'],
  runnable: (values) =>
    values.location === true ||
    values.cameraDetails === true ||
    values.dateTime === true,
  detail: (values) =>
    values.location && values.cameraDetails && values.dateTime
      ? null
      : [
          values.location && 'location',
          values.cameraDetails && 'camera',
          values.dateTime && 'date',
        ]
          .filter(Boolean)
          .join(', '),
});
