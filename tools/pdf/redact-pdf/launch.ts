// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// What to redact is the person's to mark on its pages, so the launcher
// opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Redact',
});
