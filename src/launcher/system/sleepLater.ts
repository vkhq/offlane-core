// SPDX-License-Identifier: GPL-3.0-or-later
// Sleep Later: "sleep in 30 min", "shut down at 6pm". One row, which sets it
// once pressed twice in the panel; it then shows under Timers.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { SleepLater } from '../features/sleepLater';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const SLEEP_LATER = card({
  id: 'sleep-later',
  title: 'Sleep Later',
  phrases: [
    'sleep in {time}',
    'sleep after {time}',
    'sleep at {clock}',
    'go to sleep in {time}',
    'go to sleep at {clock}',
    'put my mac to sleep in {time}',
    'put my mac to sleep at {clock}',
    'shut down in {time}',
    'shut down at {clock}',
    'shutdown in {time}',
    'shutdown at {clock}',
    'power off in {time}',
    'power off at {clock}',
    'turn off in {time}',
    'turn off at {clock}',
  ],
  program: { file: '/usr/bin/pmset', args: ['sleepnow'] },
  screen: 'list',
});

const ROW = phraseItemId(SLEEP_LATER.id, 'set');

export const sleepLaterFeature = (later: SleepLater): PhraseFeature => ({
  rows: (match) => {
    const ask = later.ask(match);
    if (!ask) return [];
    return [
      {
        id: ROW,
        source: 'phrase',
        ...later.row(ask),
        // Shutting down has no command of its own that runs as the person.
        ...(ask.kind === 'sleep' && { command: 'pmset sleepnow' }),
        actions: ['run'],
      },
    ];
  },
  run: (_run, match, _row, from) => later.press(match, from),
});
