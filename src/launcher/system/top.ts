// SPDX-License-Identifier: GPL-3.0-or-later
// Top: apps by what they use of the processor, memory and energy, an app
// and its helpers as one. "top" alone names it; "top half" stays a window
// layout, as phrases are matched whole.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { card, commandOf } from './card';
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

/** Top's rows: Top itself, live, and the Activity Board, which shows the
 *  same readings with graphs and their history in a window. */
export const topFeature = (
  openTop: () => RunResult,
  openBoard: () => Promise<RunResult>,
): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(TOP.id, 'open'),
      source: 'phrase',
      title: 'Top',
      subtitle: 'What each app uses, live',
      command: commandOf(TOP),
      actions: ['run'],
    },
    {
      id: phraseItemId(TOP.id, 'activity-board'),
      source: 'phrase',
      title: 'Activity Board',
      subtitle: 'Graphs and history, in a window',
      actions: ['run'],
    },
  ],
  run: (_run, _match, row) =>
    row.id === phraseItemId(TOP.id, 'open') ? openTop() : openBoard(),
});
