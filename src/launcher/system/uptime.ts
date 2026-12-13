// SPDX-License-Identifier: GPL-3.0-or-later
// Uptime: how long the Mac has been on since it last started, read at once,
// as a row that ↵ copies.
import { formatWall, wallTime } from '../../../shared/launcher/clock';
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { uptimeText } from '../../../shared/system/answers';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const UPTIME = card({
  id: 'uptime',
  title: 'Uptime',
  phrases: [
    'uptime',
    'up time',
    'how long has my mac been on',
    'how long has my mac been running',
    'when did my mac start',
    'when did my mac restart',
    'last restart',
    'last reboot',
    'boot time',
  ],
  program: { file: '/usr/bin/uptime', args: [] },
  screen: 'list',
});

export interface UptimeDeps {
  /** Seconds since the Mac started. */
  seconds: () => number;
  copy: (text: string) => RunResult;
  now: () => number;
  timeZone: () => string;
  locale: () => string;
}

export const uptimeFeature = (deps: UptimeDeps): PhraseFeature => ({
  rows: () => {
    const seconds = deps.seconds();
    const started = deps.now() - seconds * 1000;
    const since = formatWall(
      wallTime(started, deps.timeZone()),
      deps.locale(),
      {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
      },
    );
    return [
      {
        id: phraseItemId(UPTIME.id, 'up'),
        source: 'phrase',
        title: uptimeText(seconds),
        subtitle: `Since ${since}`,
        command: commandOf(UPTIME),
        actions: ['copy-result'],
      },
    ];
  },
  run: (_run, _match, row) => deps.copy(row.title),
});
