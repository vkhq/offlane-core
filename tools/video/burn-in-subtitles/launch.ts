// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, reencodes } from '../../launch';

// It needs a subtitle file chosen on its page: never run straight away.
export default defineLaunch({
  kind: 'editor',
  action: 'Burn In',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
});
