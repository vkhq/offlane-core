// SPDX-License-Identifier: GPL-3.0-or-later
// Top: apps by what they use of the processor, memory and energy, an app
// and its helpers as one. "top" alone names it; "top half" stays a window
// layout, as phrases are matched whole.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const TOP = card({
  id: 'top',
  title: 'Top',
  phrases: [
    'top',
    'ltop',
    'htop',
    'btop',
    'top -o cpu',
    'top -o mem',
    'cpu',
    'memory',
    "what's slowing my mac",
    'what is slowing my mac',
    "what's slowing down my mac",
    'why is my mac slow',
  ],
  program: { file: '/usr/bin/top', args: ['-o', 'cpu'] },
  screen: 'heat-map',
});

/** Until Top has a view of its own, its phrases offer the Activity Board,
 *  which shows the same readings in a window. */
export const topFeature = (
  openBoard: () => Promise<RunResult>,
): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(TOP.id, 'activity-board'),
      source: 'phrase',
      title: 'Activity Board',
      subtitle: 'What each app uses, live',
      actions: ['run'],
    },
  ],
  run: () => openBoard(),
});
