// SPDX-License-Identifier: GPL-3.0-or-later
// Is It Down: "is example.com down", "is github.com up". Its row contacts
// only the host typed, and only once it is run: a page says it is asking,
// and then whether the site answered, how fast, and whether it is the site
// or the person's own connection. The host is read by the {host} blank's
// own reader, which lets through only a host's name or an address.
import {
  type PhraseMatch,
  phraseItemId,
} from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  IS_DOWN_LIMIT_MS,
  IS_DOWN_MAX_BYTES,
  isDownCommand,
  isDownProgram,
  isDownSaid,
  readIsDown,
} from '../../../shared/system/isDown';
import type { RunProgram } from '../../system/processes';
import type { Views } from '../views';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { readPage } from './readList';

export const IS_DOWN = card({
  id: 'is-down',
  title: 'Is It Down?',
  phrases: [
    'is {host} down',
    'is {host} down?',
    'is {host} up',
    'is {host} up?',
    'is {host} working',
    'is {host} down for everyone',
    'is {host} down for everyone or just me',
    '{host} down',
    '{host} not working',
    'is it down {host}',
    'is down {host}',
    'down {host}',
    'curl -i {host}',
    'curl -si {host}',
  ],
  program: { file: '/usr/bin/curl', args: ['-sI'] },
  screen: 'list',
});

const ASK_ROW = phraseItemId(IS_DOWN.id, 'ask');

export interface IsDownDeps {
  /** Runs a program by its full path, with a time limit and a limit on
   *  what it prints. */
  run: RunProgram;
  /** Whether this Mac has an address on a network. */
  online: () => boolean;
  views: Pick<Views, 'push' | 'patch'>;
  /** Told of each page as it is shown or dropped, for tests. */
  shown?: (done: Promise<void>) => void;
}

export const isDownFeature = (deps: IsDownDeps): PhraseFeature => ({
  rows: (match: PhraseMatch) => {
    const { host } = match.blanks;
    if (host === undefined) return [];
    return [
      {
        id: ASK_ROW,
        source: 'phrase',
        title: `Is ${host} Down?`,
        subtitle: 'Whether it answers, how fast, and whether it’s you',
        command: isDownCommand(host),
        actions: ['run'],
      },
    ];
  },
  run: (_run, match): RunResult => {
    const { host } = match.blanks;
    if (host === undefined) throw new Error('Not an action for this row');
    return readPage(
      deps.views,
      {
        title: `Is ${host} Down?`,
        reading: `Asking ${host}…`,
        failed: 'It couldn’t be asked just now.',
      },
      async () => {
        const { file, args } = isDownProgram(host);
        const out = await deps.run(file, args, {
          timeoutMs: IS_DOWN_LIMIT_MS,
          maxBytes: IS_DOWN_MAX_BYTES,
        });
        const verdict = readIsDown(out.stdout, out.code, deps.online());
        const said = isDownSaid(host, verdict);
        return {
          title: said.title,
          markdown: '',
          text: said.text,
          metadata: [
            ...(verdict.status !== undefined
              ? [{ label: 'Answer', value: String(verdict.status) }]
              : []),
            ...(verdict.seconds !== undefined
              ? [{ label: 'Took', value: `${verdict.seconds.toFixed(2)} s` }]
              : []),
          ],
        };
      },
      deps.shown,
    );
  },
});
