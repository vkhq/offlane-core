// SPDX-License-Identifier: GPL-3.0-or-later
// Where Did This Come From: the web page a download came from, for a file
// held in the launcher or one chosen. Nothing is read until its row is run;
// then the file's Spotlight data is read with mdls, and its addresses are
// listed, each opened in the browser with ↵ or copied.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  addressRole,
  addressTitle,
  CAME_FROM_COMMAND,
  shortAddress,
  webAddress,
} from '../../../shared/system/cameFrom';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import type { ListOffer, ListRead, ReadList } from './readList';

export const CAME_FROM = card({
  id: 'came-from',
  title: 'Where Did This Come From?',
  phrases: [
    'where did this come from',
    'where did it come from',
    'where did this file come from',
    'where did this download come from',
    'where was this downloaded from',
    'where is this from',
    'where from',
    'downloaded from',
    'download source',
    'download link',
    'mdls',
    'mdls -name kmditemwherefroms',
  ],
  program: { file: '/usr/bin/mdls', args: ['-name', 'kMDItemWhereFroms'] },
  screen: 'list',
});

/** The most held files offered a row each. */
export const MAX_CAME_FROM_ROWS = 5;

const CHOOSE_ROW = phraseItemId(CAME_FROM.id, 'choose');
const fileRow = (at: number) => phraseItemId(CAME_FROM.id, `file-${at}`);

export interface CameFromDeps {
  /** The files held in the launcher, by path. */
  held: () => readonly string[];
  /** Asks for a file; null if none was chosen. */
  choose: () => Promise<string | null>;
  /** The addresses noted for a file; it rejects where they can't be read. */
  whereFroms: (path: string) => Promise<string[]>;
  open: (url: string) => Promise<RunResult>;
  copy: (text: string) => RunResult;
  list: Pick<ReadList, 'open'>;
}

const nameOf = (path: string) =>
  path.replace(/\/+$/, '').split('/').at(-1) || 'The file';

export const cameFromFeature = (deps: CameFromDeps): PhraseFeature => ({
  rows: () => {
    const held = deps.held().slice(0, MAX_CAME_FROM_ROWS);
    if (held.length === 0) {
      return [
        {
          id: CHOOSE_ROW,
          source: 'phrase',
          title: 'Where Did a File Come From…',
          subtitle: 'The web page a download came from',
          command: CAME_FROM_COMMAND,
          enter: 'Choose a File',
          actions: ['run'],
        },
      ];
    }
    return held.map(
      (path, at): LauncherItem => ({
        id: fileRow(at),
        source: 'phrase',
        title: `Where Did ${nameOf(path)} Come From?`,
        subtitle: 'The web page it was downloaded from',
        command: CAME_FROM_COMMAND,
        actions: ['run'],
      }),
    );
  },
  run: async (_run, _match, row): Promise<RunResult> => {
    let path: string | null;
    if (row.id === CHOOSE_ROW) {
      path = await deps.choose();
      if (path === null) return { kind: 'done', hide: false };
    } else {
      const at = deps.held().findIndex((_, index) => fileRow(index) === row.id);
      if (at < 0) throw new Error('That file isn’t held any more');
      path = deps.held()[at];
    }
    const file = path;
    const name = nameOf(file);
    return deps.list.open(
      {
        title: `Where ${name} Came From`,
        label: 'Source',
        reading: 'Reading what macOS noted…',
        failed: `What macOS noted of ${name} couldn’t be read`,
      },
      async (): Promise<ListRead> => {
        const addresses = await deps.whereFroms(file);
        return {
          sections: [
            {
              rows: addresses.map((address, at) => {
                const web = webAddress(address);
                const offers: ListOffer[] = [
                  ...(web
                    ? [
                        {
                          action: 'open' as const,
                          title: 'Open in Browser',
                          run: () => deps.open(web),
                        },
                      ]
                    : []),
                  {
                    action: 'copy-address',
                    title: 'Copy Address',
                    run: () => deps.copy(address),
                  },
                ];
                return {
                  title: addressTitle(address),
                  subtitle: `${addressRole(at)} · ${shortAddress(address)}`,
                  offers,
                };
              }),
            },
          ],
          empty: `macOS didn’t note where ${name} came from`,
        };
      },
    );
  },
});
