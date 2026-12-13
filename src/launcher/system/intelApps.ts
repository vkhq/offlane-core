// SPDX-License-Identifier: GPL-3.0-or-later
// Intel Apps: the installed apps that run only through Rosetta, and those
// that can't run at all. Its row reads nothing; once it is run, a list
// opens saying it is looking, and each app's program is read from its
// start, a few at a time, as `lipo -archs` would read it. ↵ shows an app in
// Finder; ⌘K opens it.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  appChips,
  type AppChips,
  archsOf,
  isSystemApp,
} from '../../../shared/system/intelApps';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';
import type { ListRead, ListRow, ReadList } from './readList';

export const INTEL_APPS = card({
  id: 'intel-apps',
  title: 'Intel Apps',
  phrases: [
    'intel apps',
    'intel only apps',
    'apps for intel',
    'rosetta',
    'rosetta apps',
    'apps using rosetta',
    'which apps use rosetta',
    'apple silicon apps',
    'not apple silicon',
    'lipo -archs',
  ],
  program: { file: '/usr/bin/lipo', args: ['-archs'] },
  screen: 'list',
});

/** How many apps are read at once. */
export const READ_AT_ONCE = 8;

/** One installed app. */
export interface InstalledApp {
  name: string;
  path: string;
}

export interface IntelAppsDeps {
  /** The installed apps, as the launcher knows them. */
  apps: () => readonly InstalledApp[];
  /** The full path of an app's program, from its Info.plist; null where
   *  it names none. */
  program: (app: string) => Promise<string | null>;
  /** The start of a file. */
  header: (file: string) => Promise<Uint8Array>;
  /** Whether this Mac has Apple silicon: on an Intel Mac every app runs as
   *  it is. */
  appleSilicon: () => boolean;
  reveal: (path: string) => RunResult;
  open: (path: string) => Promise<RunResult>;
  list: Pick<ReadList, 'open'>;
}

/** Runs `each` on every item, `count` at a time. */
async function inTurn<T, R>(
  items: readonly T[],
  count: number,
  each: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const at = next;
      next += 1;
      results[at] = await each(items[at]);
    }
  };
  await Promise.all(Array.from({ length: count }, worker));
  return results;
}

export const intelAppsFeature = (deps: IntelAppsDeps): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(INTEL_APPS.id, 'list'),
      source: 'phrase',
      title: 'Intel Apps',
      subtitle: 'Apps that aren’t built for Apple silicon',
      command: commandOf(INTEL_APPS),
      actions: ['run'],
    },
  ],
  run: () =>
    deps.list.open(
      {
        title: 'Intel Apps',
        searchPlaceholder: 'Search Apps…',
        label: 'App',
        reading: 'Looking at each app…',
        failed: 'The apps couldn’t be looked at',
      },
      async (): Promise<ListRead> => {
        if (!deps.appleSilicon()) {
          return {
            sections: [],
            empty: 'This Mac has an Intel chip, so every app runs as it is',
          };
        }
        const apps = deps
          .apps()
          .filter(({ path }) => !isSystemApp(path))
          .toSorted((a, b) => a.name.localeCompare(b.name));
        const chips = await inTurn(apps, READ_AT_ONCE, async (app) => {
          try {
            const program = await deps.program(app.path);
            if (!program) return null;
            const archs = archsOf(await deps.header(program));
            return archs ? appChips(archs) : null;
          } catch {
            // An app that can't be read is left out, not guessed at.
            return null;
          }
        });
        const rowsOf = (kind: AppChips, subtitle: string): ListRow[] =>
          apps
            .filter((_, at) => chips[at] === kind)
            .map((app) => ({
              title: app.name,
              subtitle: `${subtitle} · ${app.path}`,
              offers: [
                {
                  action: 'reveal',
                  title: 'Show in Finder',
                  run: () => deps.reveal(app.path),
                },
                {
                  action: 'open',
                  title: 'Open App',
                  run: () => deps.open(app.path),
                },
              ],
            }));
        return {
          sections: [
            {
              title: 'Intel Only',
              rows: rowsOf(
                'intel',
                'Runs through Rosetta, which macOS will stop offering',
              ),
            },
            {
              title: 'Won’t Open',
              rows: rowsOf('old', 'Built for chips no Mac uses now'),
            },
          ],
          empty: 'Every app is built for Apple silicon',
        };
      },
    ),
});
