// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch } from '../../launch';

// An archive may need its password, which is the person's to type on its
// page, so the launcher opens it rather than running it.
export default defineLaunch({
  kind: 'editor',
  action: 'Extract',
});
