// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// The file is enough. A picture already as small as it gets is left as it
// is, and the run says so.
export default defineLaunch({
  kind: 'instant',
  action: 'Compress',
  words: { doing: 'Compressing', done: 'Compressed' },
  remember: ['quality'],
  detail: (values) => `quality ${values.quality}`,
});
