// SPDX-License-Identifier: GPL-3.0-or-later
// Fix Something: restarts a stuck part of macOS (Finder, the Dock, the menu
// bar, AirDrop…), named in "fix airdrop", "restart dock" or "copy paste not
// working". Its phrases come from the fixed table of parts
// (shared/system/fixes.ts), so what is typed only picks a row of it.
import {
  fixCommand,
  fixPartOf,
  fixPhrases,
  fixVerb,
  KILLALL_FILE,
} from '../../../shared/system/fixes';
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const FIX = card({
  id: 'fix',
  title: 'Fix Something',
  phrases: fixPhrases(),
  program: { file: KILLALL_FILE, args: [] },
  screen: 'list',
});

/** Row ids, under the card's. */
const LIST_ROW = phraseItemId(FIX.id, 'open');
const SETTING_ROW = phraseItemId(FIX.id, 'setting');

/**
 * Its one row: the list of parts, with the one named first, or the
 * setting of a part only an administrator could restart. Nothing is
 * restarted from here: that is the list's, asked twice.
 */
export const fixFeature = (deps: {
  /** Opens the list, with a part first. */
  open: (partId?: string) => RunResult;
  /** Opens one of System Settings' panes. */
  openSetting: (url: string) => Promise<RunResult>;
}): PhraseFeature => ({
  rows: (match) => {
    const part = fixPartOf(match.phrase);
    if (part?.setting) {
      return [
        {
          id: SETTING_ROW,
          source: 'phrase',
          title: `${part.title} Settings`,
          subtitle: `Restarting ${part.named} needs an administrator`,
          actions: ['run'],
        },
      ];
    }
    const command = part && fixCommand(part);
    return [
      {
        id: LIST_ROW,
        source: 'phrase',
        title: part ? `${fixVerb(part)} ${part.title}…` : 'Fix Something…',
        subtitle: part ? part.what : 'Restart a stuck part of macOS',
        ...(command && { command }),
        actions: ['run'],
      },
    ];
  },
  run: (_run, match, row) => {
    const part = fixPartOf(match.phrase);
    if (row.id === SETTING_ROW && part?.setting) {
      return deps.openSetting(part.setting);
    }
    return deps.open(part?.id);
  },
});
