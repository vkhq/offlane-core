// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, needsPassword } from '../../launch';

// The language to translate into is chosen on its page, where a pair this
// Mac hasn't added is said first: the launcher opens it rather than running
// it. A locked PDF says first that it needs its password.
export default defineLaunch({
  kind: 'editor',
  action: 'Translate',
  needsPage: needsPassword,
});
