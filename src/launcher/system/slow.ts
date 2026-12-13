// SPDX-License-Identifier: GPL-3.0-or-later
// My Mac Is Slow: reads the processor, memory, the startup disk, heat and
// how long the Mac has been on, and says what is wrong in one sentence,
// with rows that open what helps. "my mac is slow", "fan is loud" and
// "beach ball" name it. What is wrong is decided in shared/system/slow.ts.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const SLOW = card({
  id: 'slow',
  title: 'My Mac Is Slow',
  phrases: [
    'why is my mac slow',
    'why is my mac so slow',
    'my mac is slow',
    'my mac is so slow',
    'my mac is running slow',
    'my mac is slow today',
    'mac is slow',
    'mac running slow',
    'slow mac',
    'my mac is hot',
    'mac is hot',
    'fan is loud',
    'my fan is loud',
    'the fan is loud',
    'fans are loud',
    'beach ball',
    'spinning beach ball',
    'spinning wheel',
  ],
  program: { file: '/usr/bin/top', args: ['-l', '1', '-n', '0'] },
  screen: 'list',
});

/** Its one row, which reads the Mac once it is run. */
export const slowFeature = (open: () => Promise<RunResult>): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(SLOW.id, 'open'),
      source: 'phrase',
      title: 'My Mac Is Slow',
      subtitle: 'See what is wrong, and what helps',
      command: commandOf(SLOW),
      actions: ['run'],
    },
  ],
  run: () => open(),
});
