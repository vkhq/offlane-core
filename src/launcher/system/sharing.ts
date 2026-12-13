// SPDX-License-Identifier: GPL-3.0-or-later
// What I'm Sharing: "file sharing", "shared folders", "who is connected".
// Once its row is run, it says first whether File Sharing is on, and how
// many computers are connected, then each folder listed for sharing and
// how: whether others can change it, and whether they need a password.
// While File Sharing is off no folder is called shared. Nothing is
// changed: rows open the folder or the Sharing setting.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  type SharePoint,
  SHARING_ARGS,
  SHARING_FILE,
  SHARING_SETTING,
  shareText,
  sharingHeadline,
} from '../../../shared/system/sharing';
import { whereShown } from '../../../shared/system/terminalHere';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import type { ListOffer, ListRead, ListSection, ReadList } from './readList';

export const SHARING = card({
  id: 'sharing',
  title: 'What I’m Sharing',
  phrases: [
    "what i'm sharing",
    'what am i sharing',
    'what am i sharing?',
    'what is shared',
    "what's shared",
    'file sharing',
    'shared folders',
    'my shared folders',
    'sharing',
    'who is connected',
    "who's connected",
    'who is connected to my mac',
    "who's connected to my mac",
    'sharing -l',
  ],
  program: { file: SHARING_FILE, args: SHARING_ARGS },
  screen: 'list',
});

const OPEN_ROW = phraseItemId(SHARING.id, 'open');

/** What is read once its row is run. */
export interface SharingState {
  folders: SharePoint[];
  /** Whether something listens on File Sharing's port. */
  on: boolean;
  /** How many computers are connected to it, by address. */
  connected: number;
}

export interface SharingDeps {
  read: () => Promise<SharingState>;
  /** Opens a folder in Finder, and the panel goes. */
  openFolder: (path: string) => Promise<RunResult>;
  /** Opens one of System Settings' panes. */
  openSetting: (url: string) => Promise<RunResult>;
  home: string;
  list: Pick<ReadList, 'open'>;
}

/** The list for what was read: File Sharing first, then each folder. */
export function sharingSections(
  state: SharingState,
  deps: Pick<SharingDeps, 'openFolder' | 'openSetting' | 'home'>,
): ListSection[] {
  const setting: ListOffer = {
    action: 'change-settings',
    title: 'Open Sharing Settings',
    run: () => deps.openSetting(SHARING_SETTING),
  };
  const shared = state.folders.filter((one) => one.shared).length;
  const headline = sharingHeadline(state.on, shared, state.connected);
  return [
    {
      rows: [
        {
          title: headline.title,
          subtitle: headline.subtitle,
          label: 'Setting',
          offers: [{ ...setting, action: 'open' }],
        },
      ],
    },
    {
      title: state.on ? 'Shared Folders' : 'Listed for Sharing',
      rows: state.folders.map((one) => ({
        title: one.name,
        subtitle: `${whereShown(one.path, deps.home)} · ${shareText(one, state.on)}`,
        offers: [
          {
            action: 'open',
            title: 'Open Folder',
            run: () => deps.openFolder(one.path),
          },
          setting,
        ],
      })),
    },
  ];
}

export const sharingFeature = (deps: SharingDeps): PhraseFeature => {
  const open = (): RunResult =>
    deps.list.open(
      {
        title: 'What I’m Sharing',
        searchPlaceholder: 'Search Shared Folders…',
        label: 'Folder',
        reading: 'Reading what is shared…',
        failed: 'What is shared couldn’t be read',
      },
      async (): Promise<ListRead> => ({
        sections: sharingSections(await deps.read(), deps),
        empty: 'Nothing is shared',
      }),
    );
  return {
    rows: () => [
      {
        id: OPEN_ROW,
        source: 'phrase',
        title: 'What I’m Sharing',
        subtitle: 'Shared folders, and who is connected',
        command: 'sharing -l',
        actions: ['run'],
      },
    ],
    run: () => open(),
  };
};
