// SPDX-License-Identifier: GPL-3.0-or-later
// Look Up: "ping example.com", "dig example.com", "whois example.com". Its
// rows offer all three for the host typed, the one asked for first; each
// runs only once its row is run, and its answer is shown as a page of the
// program's own text. The host is read by the {host} blank's own reader,
// which lets through only a host's name or an address.
import {
  type PhraseMatch,
  phraseItemId,
} from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  LOOK_UP_LIMIT_MS,
  LOOK_UP_MAX_BYTES,
  lookUpCommand,
  type LookUpKind,
  lookUpProgram,
  lookUpText,
} from '../../../shared/system/lookUp';
import type { RunProgram } from '../../system/processes';
import type { Views } from '../views';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const LOOK_UP = card({
  id: 'look-up',
  title: 'Look Up',
  phrases: [
    'ping {host}',
    'dig {host}',
    'nslookup {host}',
    'look up {host}',
    'lookup {host}',
    'dns {host}',
    'dns lookup {host}',
    'whois {host}',
    'who owns {host}',
  ],
  program: { file: '/sbin/ping', args: ['-c', '4'] },
  screen: 'list',
});

/** Each lookup's row: its words, and the phrases that ask for it first. */
const KINDS: Record<
  LookUpKind,
  { title: (host: string) => string; subtitle: string; first: RegExp }
> = {
  ping: {
    title: (host) => `Ping ${host}`,
    subtitle: 'Whether it answers, and how fast',
    first: /^ping /,
  },
  dig: {
    title: (host) => `Look Up ${host}`,
    subtitle: 'Its addresses, from DNS',
    first: /^(?:dig|nslookup|look ?up|dns) /,
  },
  whois: {
    title: (host) => `Who Owns ${host}`,
    subtitle: 'Who registered it, from whois',
    first: /^who/,
  },
};

const ORDER: readonly LookUpKind[] = ['ping', 'dig', 'whois'];

const kindOf = (row: string): LookUpKind | null =>
  (ORDER as readonly string[]).includes(row) ? (row as LookUpKind) : null;

export interface LookUpDeps {
  /** Runs a program by its full path, with a time limit and a limit on
   *  what it prints. */
  run: RunProgram;
  views: Pick<Views, 'push'>;
}

/** The lookups for what is typed, the one asked for first. */
function kindsFor(match: PhraseMatch): LookUpKind[] {
  const first = ORDER.find((kind) => KINDS[kind].first.test(match.phrase));
  return first
    ? [first, ...ORDER.filter((kind) => kind !== first)]
    : [...ORDER];
}

export const lookUpFeature = (deps: LookUpDeps): PhraseFeature => ({
  rows: (match) => {
    const { host } = match.blanks;
    if (host === undefined) return [];
    return kindsFor(match).map(
      (kind): LauncherItem => ({
        id: phraseItemId(LOOK_UP.id, kind),
        source: 'phrase',
        title: KINDS[kind].title(host),
        subtitle: KINDS[kind].subtitle,
        command: lookUpCommand(kind, host),
        actions: ['run'],
      }),
    );
  },
  run: async (_run, match, row): Promise<RunResult> => {
    const { host } = match.blanks;
    const kind = kindOf(row.id.split(':').at(-1) ?? '');
    if (host === undefined || kind === null) {
      throw new Error('Not an action for this row');
    }
    const { file, args } = lookUpProgram(kind, host);
    let text: string;
    try {
      const out = await deps.run(file, args, {
        timeoutMs: LOOK_UP_LIMIT_MS,
        maxBytes: LOOK_UP_MAX_BYTES,
      });
      text = lookUpText(out.stdout);
    } catch (error) {
      console.error('[launcher] A lookup didn’t finish:', error);
      return {
        kind: 'done',
        hide: false,
        toast: 'The lookup didn’t finish. Check that your Mac is online.',
        slow: true,
      };
    }
    if (text === '') {
      return { kind: 'done', hide: false, toast: 'There was no answer' };
    }
    return deps.views.push({
      type: 'detail',
      title: row.title,
      markdown: '',
      text,
    });
  },
});
