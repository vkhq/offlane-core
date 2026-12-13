// SPDX-License-Identifier: GPL-3.0-or-later
// Why Don't My Shortcuts Work: "shortcuts not working", "secure input".
// Once its row is run, macOS is asked which app holds the keyboard for a
// password, and the list says so: "Visual Studio Code is holding the
// keyboard", with Show App, and Quit through the one ender every list
// shares, asked twice and only for a press in the panel. When nothing
// holds it, the list says so, and offers the Keyboard and Accessibility
// settings. Only the one number is taken from what macOS says.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  type EndFrom,
  mayEndFrom,
  NOT_BY_HAND,
} from '../../../shared/system/endProcess';
import { type ProcessInfo, shownName } from '../../../shared/system/processes';
import {
  ACCESSIBILITY_SETTING,
  holderOf,
  IOREG_ARGS,
  IOREG_FILE,
  KEYBOARD_SETTING,
  readSecureInputPid,
} from '../../../shared/system/secureInput';
import { card } from './card';
import type { Ending } from './ending';
import type { PhraseFeature } from './phrases';
import {
  type ListOffer,
  type ListRead,
  type ListRow,
  note,
  type ReadList,
} from './readList';

export const SECURE_INPUT = card({
  id: 'secure-input',
  title: 'Why Don’t My Shortcuts Work?',
  phrases: [
    'shortcuts not working',
    'shortcuts are not working',
    "shortcuts aren't working",
    "shortcuts don't work",
    "my shortcuts don't work",
    "why don't my shortcuts work",
    "why don't my shortcuts work?",
    'keyboard shortcuts not working',
    "keyboard shortcuts don't work",
    'hotkeys not working',
    "hotkeys don't work",
    "why don't my hotkeys work",
    "why don't my hotkeys work?",
    'secure input',
    'secure keyboard entry',
    'secure input on',
    'who is holding the keyboard',
    "what's holding the keyboard",
    'ioreg',
  ],
  program: { file: IOREG_FILE, args: IOREG_ARGS },
  screen: 'list',
});

const OPEN_ROW = phraseItemId(SECURE_INPUT.id, 'open');

export interface SecureInputDeps {
  /** What `ioreg` prints, read only once a row is run. */
  read: () => Promise<string>;
  /** Every process now. */
  processes: () => Promise<ProcessInfo[]>;
  /** An open app's bundle, by its process number; null for none. */
  appPath: (pid: number) => string | null;
  /** Brings an app forward, and the panel goes. */
  showApp: (path: string) => Promise<RunResult>;
  ending: Pick<Ending, 'hand' | 'press' | 'forceOffered' | 'listen'>;
  /** Opens one of System Settings' panes. */
  openSetting: (url: string) => Promise<RunResult>;
  list: Pick<ReadList, 'open' | 'refresh'>;
}

export const secureInputFeature = (deps: SecureInputDeps): PhraseFeature => {
  /** The ender id of the app last named, so the list is read again once
   *  it has quit, or once Force Quit is offered. */
  let named: string | null = null;
  deps.ending.listen((news) => {
    if (named !== null && news.id === named) {
      deps.list.refresh().catch((error: unknown) => {
        console.error('[launcher] The keyboard couldn’t be read:', error);
      });
    }
  });

  /** Quit, and Force Quit once Quit didn't work: only by hand. */
  const quitOffer = (enderId: string, force: boolean): ListOffer => ({
    action: force ? 'force-end-process' : 'end-process',
    title: force ? 'Force Quit' : 'Quit App',
    ...(force && { danger: true as const }),
    run: async (from: EndFrom) => {
      if (!mayEndFrom(from)) return note(NOT_BY_HAND, true);
      return (await deps.ending.press(enderId, { from, force })).said;
    },
  });

  const settingRows = (): ListRow[] => [
    {
      title: 'Keyboard Shortcuts',
      subtitle: 'See which keys each shortcut uses',
      offers: [
        {
          action: 'open',
          title: 'Open Keyboard Settings',
          run: () => deps.openSetting(KEYBOARD_SETTING),
        },
      ],
    },
    {
      title: 'Accessibility',
      subtitle: 'An app’s shortcuts may need it to be allowed here',
      offers: [
        {
          action: 'open',
          title: 'Open Accessibility Settings',
          run: () => deps.openSetting(ACCESSIBILITY_SETTING),
        },
      ],
    },
  ];

  const read = async (): Promise<ListRead> => {
    named = null;
    const pid = readSecureInputPid(await deps.read());
    const all = pid === null ? [] : await deps.processes();
    const holder = pid === null ? null : holderOf(pid, all);
    if (!holder) {
      return {
        sections: [
          {
            rows: [
              {
                title: 'Nothing Is Holding the Keyboard',
                subtitle: 'Shortcuts aren’t being kept from apps now',
                offers: [],
              },
            ],
          },
          { title: 'Settings', rows: settingRows() },
        ],
        empty: 'Nothing is holding the keyboard',
      };
    }
    const name = shownName(holder);
    const enderId = deps.ending.hand(holder, all);
    named = enderId;
    const path = deps.appPath(holder.pid);
    const offers: ListOffer[] = [
      ...(path
        ? [
            {
              action: 'switch-to-app' as const,
              title: 'Show App',
              run: () => deps.showApp(path),
            },
          ]
        : []),
      ...(enderId === null
        ? []
        : [
            quitOffer(enderId, false),
            ...(deps.ending.forceOffered(enderId)
              ? [quitOffer(enderId, true)]
              : []),
          ]),
    ];
    return {
      sections: [
        {
          rows: [
            {
              title: `${name} Is Holding the Keyboard`,
              subtitle:
                enderId === null
                  ? 'Part of macOS. Close the password field it shows'
                  : 'Close its password field, or quit it, and shortcuts work again',
              offers,
            },
          ],
        },
        { title: 'Settings', rows: settingRows() },
      ],
      empty: 'Nothing is holding the keyboard',
    };
  };

  const open = (): RunResult =>
    deps.list.open(
      {
        title: 'Why Don’t My Shortcuts Work?',
        label: '',
        reading: 'Looking at the keyboard…',
        failed: 'Who is holding the keyboard couldn’t be read',
      },
      read,
    );

  return {
    rows: () => [
      {
        id: OPEN_ROW,
        source: 'phrase',
        title: 'Why Don’t My Shortcuts Work?',
        subtitle: 'Whether an app is holding the keyboard for a password',
        command: 'ioreg -n Root -d1 -a',
        actions: ['run'],
      },
    ],
    run: () => open(),
  };
};
