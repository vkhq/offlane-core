// SPDX-License-Identifier: GPL-3.0-or-later
// Reset a Permission: "reset camera for zoom" makes an app ask again for the
// camera or the microphone. Its rows change nothing: once run, a list
// offers each app with that name, and every app, and a reset is done only
// for a press in the panel, asked twice. Screen Recording opens its
// setting, as resetting it may need an administrator.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  appsNamed,
  type NamedApp,
  type Permission,
  permissionOf,
  PERMISSIONS,
  resetArgs,
  resetCommand,
  resettableApps,
} from '../../../shared/system/resetPermission';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { type ListRow, note, type ReadList } from './readList';

export const RESET_PERMISSION = card({
  id: 'reset-permission',
  title: 'Reset a Permission',
  phrases: [
    'reset camera for {name}',
    'reset camera permission for {name}',
    'reset camera access for {name}',
    'reset webcam for {name}',
    'reset microphone for {name}',
    'reset microphone permission for {name}',
    'reset microphone access for {name}',
    'reset mic for {name}',
    'reset screen recording for {name}',
    'reset camera',
    'reset camera permission',
    'reset microphone',
    'reset microphone permission',
    'reset mic',
    'reset screen recording',
    'reset permission',
    'reset permissions',
    'reset a permission',
    'reset privacy',
    'tccutil reset camera',
    'tccutil reset microphone',
  ],
  program: { file: '/usr/bin/tccutil', args: ['reset'] },
  screen: 'list',
});

const rowId = (permission: Permission) =>
  phraseItemId(RESET_PERMISSION.id, permission.id);

export interface ResetPermissionDeps {
  /** The installed apps, with their bundle ids. */
  apps: () => readonly NamedApp[];
  /** Runs tccutil with these arguments; whether it went through. No
   *  default: a test must give a fake. */
  reset: (args: string[]) => Promise<boolean>;
  openSetting: (url: string) => Promise<RunResult>;
  list: Pick<ReadList, 'open'>;
}

export const resetPermissionFeature = (
  deps: ResetPermissionDeps,
): PhraseFeature => {
  /** Resets, and says how it went. */
  const reset = async (
    permission: Permission,
    app?: NamedApp,
  ): Promise<RunResult> => {
    let done = false;
    try {
      done = await deps.reset(resetArgs(permission, app?.bundleId));
    } catch (error) {
      console.error('[launcher] A permission couldn’t be reset:', error);
    }
    const what = permission.title.toLowerCase();
    if (!done) return note(`The ${what} permission couldn’t be reset`, true);
    return note(
      app
        ? `${app.name} will ask for the ${what} again`
        : `Every app will ask for the ${what} again`,
    );
  };

  const resetRow = (permission: Permission, app?: NamedApp): ListRow => {
    const who = app ? app.name : 'Every App';
    return {
      title: `Reset ${permission.title} for ${who}`,
      subtitle: app
        ? `${app.bundleId} · it will ask again next time`
        : 'Each app will ask again next time',
      command: resetCommand(permission, app?.bundleId),
      offers: [
        {
          action: 'run',
          title: 'Reset',
          asks: `Press ↵ again to reset ${permission.title.toLowerCase()} for ${app ? app.name : 'every app'}`,
          ...(!app && { danger: true as const }),
          run: () => reset(permission, app),
        },
      ],
    };
  };

  return {
    rows: ({ phrase, blanks }) => {
      const named = permissionOf(phrase);
      const shown = named ? [named] : PERMISSIONS;
      return shown.map(
        (permission): LauncherItem => ({
          id: rowId(permission),
          source: 'phrase',
          title: permission.service
            ? `Reset ${permission.title}${blanks.name ? ` for ${blanks.name}` : ''}…`
            : `${permission.title} Settings`,
          subtitle: permission.service
            ? 'Make an app ask again'
            : 'Resetting it may need an administrator',
          enter: permission.service ? 'Choose' : 'Open Settings',
          actions: ['run'],
        }),
      );
    },
    run: (_run, { blanks }, row) => {
      const permission = PERMISSIONS.find((one) => rowId(one) === row.id);
      if (!permission) throw new Error('Not an action for this row');
      if (!permission.service) return deps.openSetting(permission.setting);
      const typed = blanks.name;
      return deps.list.open(
        {
          title: `Reset ${permission.title}`,
          label: 'App',
          reading: 'Finding the apps…',
          failed: 'The apps couldn’t be found',
        },
        async () => {
          const apps =
            typed === undefined
              ? resettableApps(deps.apps())
              : appsNamed(deps.apps(), typed);
          return {
            sections: [
              ...(apps.length > 0
                ? [
                    {
                      title: 'Apps',
                      rows: apps.map((app) => resetRow(permission, app)),
                    },
                  ]
                : []),
              {
                title:
                  typed !== undefined && apps.length === 0
                    ? `No App Is Called ${typed}`
                    : 'All Apps',
                rows: [resetRow(permission)],
              },
            ],
            empty: '',
          };
        },
      );
    },
  };
};
