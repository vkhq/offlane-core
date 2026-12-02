// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// It changes the files themselves, and every new name is to be seen before
// anything happens, so the launcher opens it with the files rather than
// running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Rename',
});
