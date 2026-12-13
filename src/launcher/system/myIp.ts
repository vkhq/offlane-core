// SPDX-License-Identifier: GPL-3.0-or-later
// My IP Address: the Mac's own address on its network, read at once from
// its interfaces, as a row that ↵ copies. The address the internet sees is
// asked of a website, so only once its own row is run.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const MY_IP = card({
  id: 'my-ip',
  title: 'My IP Address',
  phrases: [
    'ip',
    'my ip',
    'ip address',
    'my ip address',
    "what's my ip",
    'what is my ip',
    "what's my ip address",
    'what is my ip address',
    'local ip',
    'local ip address',
    'public ip',
    'public ip address',
    'external ip',
    'ifconfig',
    'ipconfig getifaddr en0',
  ],
  program: { file: '/usr/sbin/ipconfig', args: ['getifaddr', 'en0'] },
  screen: 'list',
});

/** What asking for the public address stands for. */
const PUBLIC_COMMAND = 'curl https://api.ipify.org';

const PUBLIC_ROW = phraseItemId(MY_IP.id, 'public');
const localRow = (at: number) => phraseItemId(MY_IP.id, `local-${at}`);

export interface MyIpDeps {
  /** The Mac's own addresses on its networks, read at once. */
  local: () => string[];
  /** The address the internet sees, asked of a website; null where it
   *  couldn't be had. Without it, it isn't offered. */
  publicAddress?: () => Promise<string | null>;
  /** Copies an answer, and the panel goes. */
  copy: (text: string) => RunResult;
  /** Copies text, and the panel stays to say so. */
  copyStaying: (text: string) => void;
}

/** Its rows: each local address, then the public one, to ask for; the
 *  public one first where the phrase asks for it. */
export const myIpFeature = (deps: MyIpDeps): PhraseFeature => ({
  rows: (match) => {
    const local = deps.local().map(
      (address, at): LauncherItem => ({
        id: localRow(at),
        source: 'phrase',
        title: address,
        subtitle: 'Local IP Address, on your network',
        command: commandOf(MY_IP),
        actions: ['copy-result'],
      }),
    );
    const shown: LauncherItem[] = deps.publicAddress
      ? [
          {
            id: PUBLIC_ROW,
            source: 'phrase',
            title: 'Public IP Address',
            subtitle: 'Asks a website, once you press ↵',
            command: PUBLIC_COMMAND,
            actions: ['copy-result'],
          },
        ]
      : [];
    return /public|external/i.test(match.phrase)
      ? [...shown, ...local]
      : [...local, ...shown];
  },
  run: async (_run, _match, row) => {
    if (row.id !== PUBLIC_ROW) return deps.copy(row.title);
    if (!deps.publicAddress) throw new Error('That isn’t offered');
    const address = await deps.publicAddress();
    if (address === null) {
      return {
        kind: 'done',
        hide: false,
        toast:
          'The public address couldn’t be found. Check that your Mac is online.',
        slow: true,
      };
    }
    deps.copyStaying(address);
    return {
      kind: 'done',
      hide: false,
      toast: `Public IP Address ${address}, copied`,
      slow: true,
    };
  },
});
