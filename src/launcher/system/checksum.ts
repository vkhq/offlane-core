// SPDX-License-Identifier: GPL-3.0-or-later
// Checksum: the SHA-256 of a file held in the launcher, or one chosen, and
// whether it matches one typed after the phrase ("sha256 3a7b…") or
// copied. The file is read only once its row is run, and what was copied
// is read only then. With nothing to compare it with, its hash is copied.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  CHECKSUM_COMMAND,
  checksumSaid,
  hashIn,
} from '../../../shared/system/checksum';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const CHECKSUM = card({
  id: 'checksum',
  title: 'Checksum',
  phrases: [
    'checksum',
    'sha256',
    'sha-256',
    'sha256sum',
    'shasum',
    'shasum -a 256',
    'file hash',
    'verify checksum',
    'checksum {hash}',
    'sha256 {hash}',
    'sha-256 {hash}',
    'shasum {hash}',
    'verify {hash}',
  ],
  program: { file: '/usr/bin/shasum', args: ['-a', '256'] },
  screen: 'list',
});

/** The most held files offered a row each. */
export const MAX_CHECKSUM_ROWS = 5;

const CHOOSE_ROW = phraseItemId(CHECKSUM.id, 'choose');
const fileRow = (at: number) => phraseItemId(CHECKSUM.id, `file-${at}`);

export interface ChecksumDeps {
  /** The files held in the launcher, by path. */
  held: () => readonly string[];
  /** Asks for a file; null if none was chosen. */
  choose: () => Promise<string | null>;
  /** A file's SHA-256; it rejects for anything that isn't a file. */
  hash: (path: string) => Promise<string>;
  /** What was copied, as text. */
  copied: () => Promise<string>;
  /** Copies text, and the panel stays to say so. */
  copy: (text: string) => void;
}

const nameOf = (path: string) =>
  path.replace(/\/+$/, '').split('/').at(-1) || 'The file';

export const checksumFeature = (deps: ChecksumDeps): PhraseFeature => ({
  rows: ({ blanks }) => {
    const subtitle =
      blanks.hash === undefined
        ? 'Its SHA-256, compared with one you copied'
        : 'Whether its SHA-256 is the one typed';
    const held = deps.held().slice(0, MAX_CHECKSUM_ROWS);
    if (held.length === 0) {
      return [
        {
          id: CHOOSE_ROW,
          source: 'phrase',
          title: 'Checksum of a File…',
          subtitle,
          command: CHECKSUM_COMMAND,
          actions: ['run'],
        },
      ];
    }
    return held.map(
      (path, at): LauncherItem => ({
        id: fileRow(at),
        source: 'phrase',
        title: `Checksum of ${nameOf(path)}`,
        subtitle,
        command: CHECKSUM_COMMAND,
        actions: ['run'],
      }),
    );
  },
  run: async (_run, { blanks }, row): Promise<RunResult> => {
    let path: string | null;
    if (row.id === CHOOSE_ROW) {
      path = await deps.choose();
      if (path === null) return { kind: 'done', hide: false };
    } else {
      const at = deps.held().findIndex((_, index) => fileRow(index) === row.id);
      if (at < 0) throw new Error('That file isn’t held any more');
      path = deps.held()[at];
    }
    const name = nameOf(path);
    let hash: string;
    try {
      hash = await deps.hash(path);
    } catch (error) {
      console.error('[launcher] A checksum couldn’t be made:', error);
      return {
        kind: 'done',
        hide: false,
        toast: `${name} couldn’t be read`,
      };
    }
    const copied =
      blanks.hash === undefined
        ? hashIn(await deps.copied().catch(() => ''))
        : null;
    const given =
      blanks.hash !== undefined
        ? { hash: blanks.hash, from: 'typed' as const }
        : copied === null
          ? null
          : { hash: copied, from: 'copied' as const };
    if (!given) deps.copy(hash);
    return {
      kind: 'done',
      hide: false,
      toast: checksumSaid(name, hash, given),
      slow: true,
    };
  },
});
