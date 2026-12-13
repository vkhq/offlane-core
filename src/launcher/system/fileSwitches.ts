// SPDX-License-Identifier: GPL-3.0-or-later
// Lock, Hide, Make Runnable: the files held in the launcher, or one chosen,
// each with its switches as they are now. Nothing is read until its row is
// run. A switch is turned only for a press in the panel, asked twice, and
// the file is read again afterwards to say whether it held.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  FILE_SWITCHES,
  type FileState,
  type FileSwitch,
  isOn,
  offered,
  switchCommand,
} from '../../../shared/system/fileSwitches';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { type ListRead, note, type ReadList } from './readList';

export const FILE_SWITCHES_CARD = card({
  id: 'file-switches',
  title: 'Lock, Hide, Make Runnable',
  phrases: [
    'lock file',
    'lock this file',
    'lock a file',
    'unlock file',
    'unlock this file',
    'hide file',
    'hide this file',
    'unhide file',
    'make runnable',
    'make it runnable',
    'make executable',
    'make it executable',
    'make file executable',
    'chmod +x',
    'chmod -x',
    'chflags',
    'chflags uchg',
    'chflags nouchg',
    'chflags hidden',
    'chflags nohidden',
    'file switches',
  ],
  program: { file: '/usr/bin/chflags', args: [] },
  screen: 'list',
});

/** The most held files listed. */
export const MAX_SWITCH_FILES = 5;

export interface FileSwitchesDeps {
  held: () => readonly string[];
  choose: () => Promise<string | null>;
  /** What a file is now. */
  state: (path: string) => Promise<FileState>;
  /** Turns a switch on or off. No default: a test must give a fake. */
  set: (
    path: string,
    one: FileSwitch,
    on: boolean,
    state: FileState,
  ) => Promise<void>;
  list: Pick<ReadList, 'open' | 'refresh'>;
}

const nameOf = (path: string) =>
  path.replace(/\/+$/, '').split('/').at(-1) || 'The file';

export const fileSwitchesFeature = (deps: FileSwitchesDeps): PhraseFeature => {
  /** Turns a switch, and says whether it held. */
  const turn = async (path: string, one: FileSwitch): Promise<RunResult> => {
    const name = nameOf(path);
    let before: FileState;
    try {
      before = await deps.state(path);
    } catch (error) {
      console.error('[launcher] A file couldn’t be read:', error);
      return note(`${name} couldn’t be read`, true);
    }
    const on = !isOn(one, before);
    try {
      await deps.set(path, one, on, before);
    } catch (error) {
      console.error('[launcher] A file couldn’t be changed:', error);
    }
    const after = await deps.state(path).catch(() => before);
    await deps.list.refresh();
    if (isOn(one, after) !== on) {
      return note(
        one.id !== 'lock' && before.flags.includes('uchg')
          ? `${name} is locked, so it couldn’t be changed`
          : `${name} couldn’t be changed`,
        true,
      );
    }
    return note(`${name} is ${on ? 'now' : 'no longer'} ${one.said}`);
  };

  const open = (paths: readonly string[]): RunResult =>
    deps.list.open(
      {
        title: 'Lock, Hide, Make Runnable',
        label: 'Setting',
        reading: 'Reading the files…',
        failed: 'The files couldn’t be read',
      },
      async (): Promise<ListRead> => ({
        sections: await Promise.all(
          paths.map(async (path) => {
            const name = nameOf(path);
            const state = await deps.state(path).catch(() => null);
            if (!state) {
              return {
                title: name,
                rows: [{ title: `${name} couldn’t be read`, offers: [] }],
              };
            }
            return {
              title: name,
              rows: FILE_SWITCHES.filter((one) => offered(one, state)).map(
                (one) => {
                  const on = isOn(one, state);
                  return {
                    title: one.title,
                    subtitle: `${on ? 'On' : 'Off'} · ${one.what}`,
                    command: switchCommand(one, !on),
                    offers: [
                      {
                        action: 'run' as const,
                        title: on ? 'Turn Off' : 'Turn On',
                        asks: `Press ↵ again to ${on ? one.off : one.on} ${name}`,
                        run: () => turn(path, one),
                      },
                    ],
                  };
                },
              ),
            };
          }),
        ),
        empty: 'There are no files to change',
      }),
    );

  return {
    rows: () => {
      const held = deps.held();
      return [
        {
          id: phraseItemId(FILE_SWITCHES_CARD.id, 'open'),
          source: 'phrase',
          title:
            held.length === 1
              ? `Lock, Hide or Make Runnable: ${nameOf(held[0])}`
              : held.length > 1
                ? 'Lock, Hide or Make Runnable: Held Files'
                : 'Lock, Hide or Make Runnable…',
          subtitle: 'A switch for each, as it is now',
          ...(held.length === 0 && { enter: 'Choose a File' }),
          actions: ['run'],
        },
      ];
    },
    run: async (): Promise<RunResult> => {
      const held = deps.held().slice(0, MAX_SWITCH_FILES);
      if (held.length > 0) return open(held);
      const chosen = await deps.choose();
      return chosen === null ? { kind: 'done', hide: false } : open([chosen]);
    },
  };
};
