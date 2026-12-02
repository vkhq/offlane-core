// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, needsPassword } from '../../launch';

// Summarize opens its page from the launcher, where Apple Intelligence
// turned off or still getting ready is said before anything runs, and the
// summary is read on its card. A locked PDF says first that it needs its
// password.
export default defineLaunch({
  kind: 'editor',
  action: 'Summarize',
  needsPage: needsPassword,
});
