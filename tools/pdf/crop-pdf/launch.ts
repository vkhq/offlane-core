// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// Where the box goes is the person's to draw on its page, so the launcher
// opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Crop',
});
