// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, reencodes } from '../../launch';

// Only a recording made in Offlane has its clicks noted, and its zooms are
// the person's to look over on its page, so the launcher opens it.
export default defineLaunch({
  kind: 'editor',
  action: 'Apply',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
});
