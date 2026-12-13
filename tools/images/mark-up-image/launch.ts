// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// What to draw is the person's to choose on its page, so the launcher
// opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Mark Up',
});
