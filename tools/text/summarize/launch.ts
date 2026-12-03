// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, needsPassword } from '../../launch';

// A document is enough: it is summarized at the length and in the style
// used last, a paragraph of medium length until others are chosen. Apple
// Intelligence turned off or still getting ready dims its row, and ↵ opens
// the page, which says what to do. A locked PDF says first that it needs
// its password.
export default defineLaunch({
  kind: 'instant',
  action: 'Summarize',
  words: { doing: 'Summarizing', done: 'Summarized' },
  remember: ['length', 'style'],
  // "medium, paragraph"
  detail: ({ length, style }) =>
    `${String(length)}, ${String(style)}`.toLowerCase(),
  needsPage: needsPassword,
});
