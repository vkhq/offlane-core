// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// Where the numbers go is the person's to see and choose on its page, so
// the launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Add Page Numbers',
});
