// SPDX-License-Identifier: GPL-3.0-or-later
// New UUID: a random one, made in the core, as a row that ↵ copies. The
// one shown is kept until it is copied, so ↵ copies what was seen; then a
// new one is made.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const UUID = card({
  id: 'uuid',
  title: 'New UUID',
  phrases: [
    'uuid',
    'new uuid',
    'uuidgen',
    'guid',
    'new guid',
    'generate uuid',
    'generate a uuid',
    'make a uuid',
    'random uuid',
  ],
  program: { file: '/usr/bin/uuidgen', args: [] },
  screen: 'list',
});

export interface UuidDeps {
  /** A new random UUID. */
  make: () => string;
  copy: (text: string) => RunResult;
}

export function uuidFeature(deps: UuidDeps): PhraseFeature {
  let shown: string | null = null;
  return {
    rows: () => {
      // Written as uuidgen writes it.
      shown ??= deps.make().toUpperCase();
      return [
        {
          id: phraseItemId(UUID.id, 'new'),
          source: 'phrase',
          title: shown,
          subtitle: 'A new UUID: ↵ copies it',
          command: commandOf(UUID),
          actions: ['copy-result'],
        },
      ];
    },
    run: (_run, _match, row) => {
      shown = null;
      return deps.copy(row.title);
    },
  };
}
