// SPDX-License-Identifier: GPL-3.0-or-later
// Servers I Know: the hosts named in the person's SSH settings, each opened
// in Terminal by its name, so that its settings apply. Only Host lines'
// names are read, with the address, user and port each names; no key is
// ever read. "ssh staging" opens that host, once its row is run and only
// if the settings name it; nothing typed is ever passed on otherwise.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { hostText, type SshHost, sshUrl } from '../../../shared/system/ssh';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { type ListRead, note, type ReadList } from './readList';

export const SERVERS = card({
  id: 'servers',
  title: 'Servers I Know',
  phrases: [
    'servers i know',
    'my servers',
    'ssh',
    'ssh hosts',
    'ssh servers',
    'ssh config',
    'ssh {server}',
    'ssh to {server}',
  ],
  screen: 'list',
});

const LIST_ROW = phraseItemId(SERVERS.id, 'list');
const OPEN_ROW = phraseItemId(SERVERS.id, 'open');

export interface ServersDeps {
  /** The hosts the settings name. */
  hosts: () => Promise<SshHost[]>;
  /** Opens an address, and the panel goes. */
  open: (url: string) => Promise<RunResult>;
  copy: (text: string) => RunResult;
  list: Pick<ReadList, 'open'>;
}

export const serversFeature = (deps: ServersDeps): PhraseFeature => {
  const openHost = (name: string): Promise<RunResult> | RunResult => {
    const url = sshUrl(name);
    return url ? deps.open(url) : note('That server can’t be opened');
  };

  const openList = (): RunResult =>
    deps.list.open(
      {
        title: 'Servers I Know',
        searchPlaceholder: 'Search Servers…',
        label: 'Server',
        reading: 'Reading your SSH settings…',
        failed: 'Your SSH settings couldn’t be read',
      },
      async (): Promise<ListRead> => ({
        sections: [
          {
            rows: (await deps.hosts()).map((host) => ({
              title: host.name,
              subtitle: hostText(host),
              command: `ssh ${host.name}`,
              offers: [
                {
                  action: 'open',
                  title: 'Open in Terminal',
                  run: () => openHost(host.name),
                },
                {
                  action: 'copy-result',
                  title: 'Copy Command',
                  run: () => deps.copy(`ssh ${host.name}`),
                },
              ],
            })),
          },
        ],
        empty: 'Your SSH settings name no servers',
      }),
    );

  return {
    rows: ({ blanks }) => {
      const { server } = blanks;
      return [
        ...(server !== undefined
          ? [
              {
                id: OPEN_ROW,
                source: 'phrase' as const,
                title: `Open ${server} in Terminal`,
                subtitle: 'If your SSH settings name it',
                command: `ssh ${server}`,
                actions: ['open' as const],
              },
            ]
          : []),
        {
          id: LIST_ROW,
          source: 'phrase',
          title: 'Servers I Know',
          subtitle: 'The servers in your SSH settings',
          actions: ['run'],
        },
      ];
    },
    run: async (_run, { blanks }, row): Promise<RunResult> => {
      if (row.id === OPEN_ROW && blanks.server !== undefined) {
        const name = blanks.server;
        const known = (await deps.hosts()).some((host) => host.name === name);
        return known ? openHost(name) : openList();
      }
      return openList();
    },
  };
};
