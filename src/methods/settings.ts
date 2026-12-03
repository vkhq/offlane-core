// Settings and the settings each tool was last run with, as methods. Both
// need `settings`, which only Offlane's own app may hold: settings become
// yt-dlp's arguments and say where every file is saved, so no AI app may
// read or change them. The folder downloads are saved to is changed only
// by Offlane's own app, after the person chose it in a dialog, and only to
// an existing folder the person owns. This file imports no Electron, so the
// core can carry it as it is.
import { statSync } from 'node:fs';
import path from 'node:path';

import type { RememberedSettings } from '../../shared/toolSettings';
import type { BrowserChoice, Settings } from '../../shared/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { SettingsStore } from '../storage/settings';
import type { ToolSettings } from '../storage/tool-settings';

/** What is known of a folder on disk: enough to tell whose it is. */
export type FolderStat = { isDirectory(): boolean; uid: number };

export type SettingsMethodsDeps = {
  settings: Pick<SettingsStore, 'get' | 'update'>;
  /** The browsers whose cookies yt-dlp may read, as installed here. */
  browsers: () => BrowserChoice[];
  /** The person's own user id; the process's unless given. */
  uid?: number;
  /** What a path is on disk, or null when nothing is there; it follows
   *  links, as a download is saved through them. */
  stat?: (file: string) => FolderStat | null;
};

export type ToolSettingsMethodsDeps = {
  toolSettings: Pick<ToolSettings, 'all'>;
};

const statFolder = (file: string): FolderStat | null => {
  try {
    return statSync(file);
  } catch {
    return null;
  }
};

/** Methods that take nothing still refuse anything but nothing or `{}`,
 *  so a caller can't hide data in a call that ignores it. */
const none = (raw: unknown): void => {
  if (raw === undefined || raw === null) return;
  if (
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).length > 0
  ) {
    throw new Error('Invalid request');
  }
};

/**
 * A change to the settings, checked for its shape. Each value is checked
 * again, and clamped or refused, as the store merges it. A folder must be
 * a whole path of a sensible length; whether it may be used is decided as
 * the change is made, knowing who asked.
 */
export function checkPatch(raw: unknown): Partial<Settings> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid settings');
  }
  const patch = raw as Partial<Settings>;
  if (
    patch.downloadDir !== undefined &&
    (typeof patch.downloadDir !== 'string' ||
      patch.downloadDir.length > 4096 ||
      !path.isAbsolute(patch.downloadDir))
  ) {
    throw new Error('Invalid folder');
  }
  return patch;
}

/**
 * Why a folder can't be where downloads are saved, or null when it can: it
 * must be there, be a folder, and belong to the person, so no caller can
 * point the app's saves into another user's or the system's folders.
 */
export function downloadDirProblem(
  found: FolderStat | null,
  uid: number,
): string | null {
  if (!found) return 'That folder no longer exists.';
  if (!found.isDirectory()) return 'Choose a folder, not a file.';
  if (found.uid !== uid) return 'Choose a folder of your own.';
  return null;
}

export function settingsMethods(
  deps: SettingsMethodsDeps,
): Method<unknown, unknown>[] {
  const { settings } = deps;
  const stat = deps.stat ?? statFolder;
  const uid = () => deps.uid ?? process.getuid?.() ?? -1;

  const methods = [
    defineMethod({
      name: 'settings.get',
      scope: 'settings',
      params: none,
      run: (): Settings => settings.get(),
    }),
    defineMethod({
      name: 'settings.update',
      scope: 'settings',
      params: checkPatch,
      run: (ctx, patch): Settings => {
        if (patch.downloadDir !== undefined) {
          // Only Offlane's own app shows the dialog a folder comes from.
          if (ctx.principal.kind !== 'app') {
            throw new Error('Only Offlane can change where files are saved.');
          }
          const problem = downloadDirProblem(stat(patch.downloadDir), uid());
          if (problem) throw new Error(problem);
        }
        return settings.update(patch);
      },
    }),
    defineMethod({
      name: 'settings.browsers',
      scope: 'settings',
      params: none,
      run: (): BrowserChoice[] => deps.browsers(),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function toolSettingsMethods(
  deps: ToolSettingsMethodsDeps,
): Method<unknown, unknown>[] {
  return [
    defineMethod({
      name: 'toolSettings.all',
      scope: 'settings',
      params: none,
      run: (): RememberedSettings => deps.toolSettings.all(),
    }),
  ] as Method<unknown, unknown>[];
}

/** Adds the settings' and tool settings' methods to `registry`. */
export function addSettingsMethods(
  registry: Registry,
  deps: SettingsMethodsDeps & ToolSettingsMethodsDeps,
): void {
  for (const method of [
    ...settingsMethods(deps),
    ...toolSettingsMethods(deps),
  ]) {
    registry.add(method);
  }
}
