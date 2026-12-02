// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// The new audio is a second file only its page takes, so the launcher
// opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Replace Audio',
});
