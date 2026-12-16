// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder as methods: how it stands, choosing it, its password,
// saving now, Check Folder, moving it and letting it go. Every one needs
// `settings`, which only Offlane's own app holds and no grant, launcher or
// Shortcuts extension ever may: they name the folder's path and take its
// password. Every argument is untrusted and checked here for its shape, and
// again by the folder's service. No Electron import.
import { FOLDER_USES, type FolderUse } from '../../shared/folder/api';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { OfflaneFolderService } from '../folder/service';

export type FolderMethodsDeps = {
  folder: Pick<
    OfflaneFolderService,
    | 'view'
    | 'choose'
    | 'useHere'
    | 'setPassword'
    | 'unlock'
    | 'saveNow'
    | 'check'
    | 'move'
    | 'stop'
  >;
};

/** The longest path taken: as macOS allows. */
const MAX_PATH = 1024;
/** The longest password taken: far more than anyone types. */
const MAX_PASSWORD = 1024;

/** A params object's fields; anything else is refused, so a caller can't
 *  hide data in a call. */
function fields(raw: unknown, names: readonly string[]) {
  const given = raw ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('Invalid request');
  }
  if (Object.keys(given).some((key) => !names.includes(key))) {
    throw new Error('Invalid request');
  }
  return given as Record<string, unknown>;
}

/** A picked folder, and what to do with it if anything yet. */
export function checkPicked(raw: unknown): { path: string; use?: FolderUse } {
  const { path, use } = fields(raw, ['path', 'use']);
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.length > MAX_PATH ||
    !path.startsWith('/') ||
    path.includes('\u0000')
  ) {
    throw new Error('Invalid request');
  }
  if (use === undefined) return { path };
  if (!FOLDER_USES.includes(use as FolderUse)) {
    throw new Error('Invalid request');
  }
  return { path, use: use as FolderUse };
}

/** A password, as typed. What it may be is the folder's to say. */
export function checkPassword(raw: unknown): { password: string } {
  const { password } = fields(raw, ['password']);
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > MAX_PASSWORD
  ) {
    throw new Error('Invalid request');
  }
  return { password };
}

export function folderMethods(
  deps: FolderMethodsDeps,
): Method<unknown, unknown>[] {
  const { folder } = deps;
  const methods = [
    // How the folder stands; also told on its topic as it changes.
    defineMethod({
      name: 'folder.state',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.view(),
    }),
    // Without `use`, what can be done with a picked folder; with it, that
    // is done, once the person said so.
    defineMethod({
      name: 'folder.choose',
      scope: 'settings',
      params: checkPicked,
      run: (_ctx, { path, use }) => folder.choose(path, use),
    }),
    // The folder names another Mac, and the person said to use it here.
    defineMethod({
      name: 'folder.useHere',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.useHere(),
    }),
    defineMethod({
      name: 'folder.setPassword',
      scope: 'settings',
      params: checkPassword,
      run: (_ctx, { password }) => folder.setPassword(password),
    }),
    defineMethod({
      name: 'folder.unlock',
      scope: 'settings',
      params: checkPassword,
      run: (_ctx, { password }) => folder.unlock(password),
    }),
    defineMethod({
      name: 'folder.saveNow',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.saveNow(),
    }),
    defineMethod({
      name: 'folder.check',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.check(),
    }),
    defineMethod({
      name: 'folder.move',
      scope: 'settings',
      params: checkPicked,
      run: (_ctx, { path, use }) => folder.move(path, use),
    }),
    defineMethod({
      name: 'folder.stop',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.stop(),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds the folder's methods to `registry`. */
export function addFolderMethods(
  registry: Registry,
  deps: FolderMethodsDeps,
): void {
  for (const method of folderMethods(deps)) registry.add(method);
}
