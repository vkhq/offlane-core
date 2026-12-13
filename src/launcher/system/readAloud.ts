// SPDX-License-Identifier: GPL-3.0-or-later
// Read It Aloud: "read aloud", "read the clipboard". Read Aloud is already
// a command, so a phrase only starts it, on the text selected or else
// copied, and Stop Reading stops it.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const READ_ALOUD = card({
  id: 'read-aloud',
  title: 'Read It Aloud',
  phrases: [
    'read aloud',
    'read it aloud',
    'read this aloud',
    'read this out',
    'read it out',
    'read the clipboard',
    'read clipboard',
    'read clipboard aloud',
    'speak clipboard',
    'say clipboard',
    'speak this',
    'say this',
    'text to speech',
  ],
  program: { file: '/usr/bin/say', args: [] },
  screen: 'list',
});

export const readAloudFeature = (
  start: () => Promise<RunResult>,
): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(READ_ALOUD.id, 'start'),
      source: 'phrase',
      title: 'Read Aloud',
      subtitle: 'What you selected, or else copied',
      actions: ['read-aloud'],
    },
  ],
  run: () => start(),
});
