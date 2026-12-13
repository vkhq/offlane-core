// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, reencodes } from '../../launch';
import { fitDetail } from '../../options';

// The file is enough: it is made smaller at the quality last used. A size
// to fit under is chosen on the tool's page.
export default defineLaunch({
  kind: 'instant',
  action: 'Compress',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
  words: { doing: 'Compressing', done: 'Compressed' },
  remember: ['quality'],
  detail: fitDetail,
});
