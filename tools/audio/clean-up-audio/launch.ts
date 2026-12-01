// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// The file is enough: it is cleaned up as it was last time, or by default
// if that turned everything off.
export default defineLaunch({
  kind: 'instant',
  action: 'Clean Up',
  words: { doing: 'Cleaning up', done: 'Cleaned up' },
  remember: ['reduceNoise', 'normalizeVolume', 'removeSilence'],
  runnable: (values) =>
    values.reduceNoise === true ||
    values.normalizeVolume === true ||
    values.removeSilence === true,
  detail: (values) =>
    [
      values.reduceNoise && 'noise',
      values.normalizeVolume && 'volume',
      values.removeSilence && 'silences',
    ]
      .filter(Boolean)
      .join(', ') || null,
});
