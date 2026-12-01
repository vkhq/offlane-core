// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, reencodes } from '../../launch';

// The box is drawn on the video.
export default defineLaunch({
  kind: 'editor',
  action: 'Crop',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
});
