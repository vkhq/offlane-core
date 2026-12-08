// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// What kind of archive, its name and whether it is locked are the person's
// to choose on its page, so the launcher opens it with the files rather
// than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Create Archive',
});
