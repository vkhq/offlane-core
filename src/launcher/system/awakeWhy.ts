// SPDX-License-Identifier: GPL-3.0-or-later
// What's Keeping My Mac Awake: each app or process that holds the Mac
// awake, as macOS's power settings list them.
import { card } from './card';

export const AWAKE_WHY = card({
  id: 'awake-why',
  title: 'What’s Keeping My Mac Awake',
  phrases: [
    "why won't my mac sleep",
    "why won't the mac sleep",
    "why doesn't my mac sleep",
    'who is keeping my mac awake',
    "who's keeping my mac awake",
    'what is keeping my mac awake',
    "what's keeping my mac awake",
    'pmset -g assertions',
  ],
  program: { file: '/usr/bin/pmset', args: ['-g', 'assertions'] },
  screen: 'list',
});
