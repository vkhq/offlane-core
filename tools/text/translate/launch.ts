// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, needsPassword } from '../../launch';

// One row a language this Mac translates into, the person's own first, its
// source detected; the rest once something is typed. Until the Mac's
// languages are known, only the page is offered. A pair this Mac hasn't
// added is said by the run before any work. A locked PDF says first that
// it needs its password.
export default defineLaunch({
  kind: 'choice',
  action: 'Translate',
  words: { doing: 'Translating', done: 'Translated' },
  languages: { key: 'to', title: (language) => `Translate to ${language}` },
  needsPage: needsPassword,
});
