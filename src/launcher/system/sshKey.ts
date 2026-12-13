// SPDX-License-Identifier: GPL-3.0-or-later
// Copy My SSH Key: copies the person's public SSH key, to paste into a site
// that asks for it. Only a ".pub" file in ~/.ssh whose whole text reads as
// a public key is ever read or copied: never a private key, whatever its
// file is called. Nothing is read until its row is run; with more than one
// key, they are listed, the newest kind first.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { keyKindText } from '../../../shared/system/ssh';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { note, type ReadList } from './readList';

export const SSH_KEY = card({
  id: 'ssh-key',
  title: 'Copy My SSH Key',
  phrases: [
    'ssh key',
    'ssh keys',
    'my ssh key',
    'copy ssh key',
    'copy my ssh key',
    'ssh public key',
    'public key',
    'public ssh key',
    'copy public key',
    'id_rsa.pub',
    'id_ed25519.pub',
    'pbcopy < ~/.ssh/id_ed25519.pub',
    'pbcopy < ~/.ssh/id_rsa.pub',
  ],
  screen: 'list',
});

export interface SshKeyDeps {
  /** The public keys there are, the newest kind first. */
  keys: () => Promise<{ file: string; kind: string; key: string }[]>;
  /** Copies text, and the panel goes. */
  copy: (text: string) => RunResult;
  list: Pick<ReadList, 'open'>;
}

export const sshKeyFeature = (deps: SshKeyDeps): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(SSH_KEY.id, 'copy'),
      source: 'phrase',
      title: 'Copy My SSH Key',
      subtitle: 'Your public key, never the private one',
      command: 'pbcopy < ~/.ssh/id_ed25519.pub',
      enter: 'Copy Key',
      actions: ['copy-result'],
    },
  ],
  run: async (): Promise<RunResult> => {
    let keys: { file: string; kind: string; key: string }[];
    try {
      keys = await deps.keys();
    } catch (error) {
      console.error('[launcher] The public keys couldn’t be read:', error);
      return note('Your SSH keys couldn’t be read', true);
    }
    if (keys.length === 0) {
      return note('There is no public SSH key in your .ssh folder', true);
    }
    if (keys.length === 1) return deps.copy(keys[0].key);
    return deps.list.open(
      {
        title: 'Copy My SSH Key',
        label: 'Key',
        reading: 'Reading your keys…',
        failed: 'Your SSH keys couldn’t be read',
      },
      async () => ({
        sections: [
          {
            rows: keys.map((one) => ({
              title: one.file,
              subtitle: keyKindText(one.kind),
              offers: [
                {
                  action: 'copy-result',
                  title: 'Copy Key',
                  run: () => deps.copy(one.key),
                },
              ],
            })),
          },
        ],
        empty: 'There is no public SSH key in your .ssh folder',
      }),
    );
  },
});
