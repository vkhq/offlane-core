// SPDX-License-Identifier: GPL-3.0-or-later
// Extensions: "system extensions", "kernel extensions". Once its row is
// run, what has installed itself into macOS is listed by kind, each with
// the app it came with and whether it is on. Nothing is changed: each row
// opens Login Items & Extensions, where it is allowed or turned off.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  appOf,
  EXTENSIONS_ARGS,
  EXTENSIONS_FILE,
  EXTENSIONS_SETTING,
  type InstalledApp,
  kindTitle,
  type SystemExtension,
  stateText,
} from '../../../shared/system/extensions';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import type { ListRead, ListSection, ReadList } from './readList';

export const EXTENSIONS = card({
  id: 'extensions',
  title: 'Extensions',
  phrases: [
    'extensions',
    'system extensions',
    'my extensions',
    'mac extensions',
    'macos extensions',
    'kernel extensions',
    'kexts',
    'network extensions',
    'driver extensions',
    'what is installed into macos',
    'systemextensionsctl',
    'systemextensionsctl list',
  ],
  program: { file: EXTENSIONS_FILE, args: EXTENSIONS_ARGS },
  screen: 'list',
});

const OPEN_ROW = phraseItemId(EXTENSIONS.id, 'open');

export interface ExtensionsDeps {
  /** What the program prints, read only once a row is run. */
  read: () => Promise<SystemExtension[]>;
  /** The apps installed. */
  apps: () => readonly InstalledApp[];
  /** Opens one of System Settings' panes. */
  openSetting: (url: string) => Promise<RunResult>;
  copy: (text: string) => RunResult;
  list: Pick<ReadList, 'open'>;
}

/** The extensions by kind, each kind in the order first listed. */
export function extensionSections(
  found: readonly SystemExtension[],
  apps: readonly InstalledApp[],
  deps: Pick<ExtensionsDeps, 'openSetting' | 'copy'>,
): ListSection[] {
  const byKind = new Map<string, ListSection>();
  for (const one of found) {
    const title = kindTitle(one.kind);
    let section = byKind.get(title);
    if (!section) {
      section = { title, rows: [] };
      byKind.set(title, section);
    }
    const app = appOf(one.bundleId, apps);
    section.rows.push({
      title: one.name,
      subtitle: [
        // A driver may be named by its bundle id alone.
        ...(app
          ? [`From ${app.name}`]
          : one.bundleId === one.name
            ? []
            : [one.bundleId]),
        stateText(one),
        ...(one.version ? [one.version.split('/')[0]] : []),
      ].join(' · '),
      offers: [
        {
          action: 'open',
          title: 'Open Login Items & Extensions',
          run: () => deps.openSetting(EXTENSIONS_SETTING),
        },
        {
          action: 'copy-result',
          title: 'Copy Bundle ID',
          run: () => deps.copy(one.bundleId),
        },
      ],
    });
  }
  return [...byKind.values()];
}

export const extensionsFeature = (deps: ExtensionsDeps): PhraseFeature => {
  const open = (): RunResult =>
    deps.list.open(
      {
        title: 'Extensions',
        searchPlaceholder: 'Search Extensions…',
        label: 'Extension',
        reading: 'Reading extensions…',
        failed: 'The extensions couldn’t be read',
      },
      async (): Promise<ListRead> => ({
        sections: extensionSections(await deps.read(), deps.apps(), deps),
        empty: 'Nothing has installed an extension into macOS',
      }),
    );
  return {
    rows: () => [
      {
        id: OPEN_ROW,
        source: 'phrase',
        title: 'Extensions',
        subtitle: 'What has installed itself into macOS, and its app',
        command: 'systemextensionsctl list',
        actions: ['run'],
      },
    ],
    run: () => open(),
  };
};
