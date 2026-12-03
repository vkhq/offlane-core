// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, reencodes } from '../../launch';

// The part to turn into a GIF is chosen on the video.
export default defineLaunch({
  kind: 'editor',
  action: 'Create GIF',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
});
