// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';
import { fitDetail } from '../../options';

// The file is enough, at the quality last used: a size to fit under is
// chosen on the tool's page. A picture already as small as it gets is left
// as it is, and the run says so.
export default defineLaunch({
  kind: 'instant',
  action: 'Compress',
  words: { doing: 'Compressing', done: 'Compressed' },
  remember: ['quality'],
  detail: fitDetail,
});
