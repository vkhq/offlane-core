// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, reencodes } from '../../launch';

// Its start and end are the person's to set: never run with 0 to 10 s.
export default defineLaunch({
  kind: 'editor',
  action: 'Trim',
  // It re-encodes the picture, which can't be read from HEVC.
  refuses: reencodes,
});
