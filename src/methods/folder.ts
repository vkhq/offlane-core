// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder as methods: how it stands, choosing it, its password,
// saving now, Check Folder, moving it, putting where it was in the Trash,
// letting it go, and an update of it that didn't finish or is to be put
// back. Every one needs
// `settings`, which only Offlane's own app holds and no grant, launcher or
// Shortcuts extension ever may: they name the folder's path and take its
// password. Every argument is untrusted and checked here for its shape, and
// again by the folder's service. No Electron import.
import {
  FOLDER_USES,
  type FolderOpen,
  type FolderUse,
} from '../../shared/folder/api';
import { isClashChoice } from '../../shared/folder/opening';
import {
  MAX_STILL_NEEDED_PAGE,
  readStillNeededCursor,
} from '../../shared/folder/stillNeeded';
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
    | 'trashOld'
    | 'keepOld'
    | 'stop'
    | 'stillNeeded'
    | 'updateAgain'
    | 'putBack'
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

/** What the person chose as a folder in use already is opened here:
 *  `clash` must be given for the rest to be. */
function checkOpen(
  given: Record<string, unknown>,
  password: boolean,
): FolderOpen | undefined {
  const { clash, setUpLike } = given;
  const typed = password ? given.password : undefined;
  if (clash === undefined) {
    if (setUpLike !== undefined || typed !== undefined) {
      throw new Error('Invalid request');
    }
    return undefined;
  }
  if (!isClashChoice(clash)) throw new Error('Invalid request');
  if (setUpLike !== undefined && typeof setUpLike !== 'boolean') {
    throw new Error('Invalid request');
  }
  if (typed !== undefined) checkPassword({ password: typed });
  return {
    clash,
    ...(setUpLike === undefined ? {} : { setUpLike }),
    ...(typed === undefined ? {} : { password: typed as string }),
  };
}

/** A picked folder, and what to do with it if anything yet. */
export function checkPicked(raw: unknown): { path: string; use?: FolderUse } {
  const { path, use } = checkPath(fields(raw, ['path', 'use']));
  return use === undefined ? { path } : { path, use };
}

/** A folder picked to be chosen, what to do with it if anything yet, and,
 *  for one in use already, what the person chose for it. */
export function checkChosen(raw: unknown): {
  path: string;
  use?: FolderUse;
  clash?: FolderOpen['clash'];
  setUpLike?: boolean;
  password?: string;
} {
  const given = fields(raw, ['path', 'use', 'clash', 'setUpLike', 'password']);
  const { path, use } = checkPath(given);
  const open = checkOpen(given, true);
  if (use === undefined) {
    if (open !== undefined) throw new Error('Invalid request');
    return { path };
  }
  // Chosen only for a folder in use already, which is opened as it is.
  if (open !== undefined && use !== 'open') throw new Error('Invalid request');
  return { path, use, ...open };
}

/** A picked path, and what to do with it, checked for their shape. */
function checkPath(given: Record<string, unknown>): {
  path: string;
  use?: FolderUse;
} {
  const { path, use } = given;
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

/** What `folder.useHere` may be given: what the person chose where this
 *  Mac and the folder differ, if they were asked. */
export function checkUseHere(raw: unknown): {
  clash?: FolderOpen['clash'];
  setUpLike?: boolean;
} {
  return { ...checkOpen(fields(raw, ['clash', 'setUpLike']), false) };
}

/** What the person chose, from checked params; none without `clash`. */
function openOf(given: {
  clash?: FolderOpen['clash'];
  setUpLike?: boolean;
  password?: string;
}): FolderOpen | undefined {
  if (given.clash === undefined) return undefined;
  return {
    clash: given.clash,
    ...(given.setUpLike === undefined ? {} : { setUpLike: given.setUpLike }),
    ...(given.password === undefined ? {} : { password: given.password }),
  };
}

/** Whether a password, as typed, has a shape that can be one. */
const isTyped = (password: unknown): password is string =>
  typeof password === 'string' &&
  password.length > 0 &&
  password.length <= MAX_PASSWORD;

/** A password, as typed. What it may be is the folder's to say. */
export function checkPassword(raw: unknown): { password: string } {
  const { password } = fields(raw, ['password']);
  if (!isTyped(password)) throw new Error('Invalid request');
  return { password };
}

/** A new password, and the one the folder has now if it was typed: a Mac
 *  that keeps the folder's key needs none, which is how a forgotten
 *  password is put right. */
export function checkNewPassword(raw: unknown): {
  password: string;
  current?: string;
} {
  const { password, current } = fields(raw, ['password', 'current']);
  if (!isTyped(password)) throw new Error('Invalid request');
  if (current === undefined) return { password };
  if (!isTyped(current)) throw new Error('Invalid request');
  return { password, current };
}

/** Where a page of what this Mac still needs starts, and how long it is. */
export function checkStillNeeded(raw: unknown): {
  cursor?: string;
  limit?: number;
} {
  const { cursor, limit } = fields(raw, ['cursor', 'limit']);
  if (cursor !== undefined && readStillNeededCursor(cursor) === null) {
    throw new Error('Invalid request');
  }
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_STILL_NEEDED_PAGE)
  ) {
    throw new Error('Invalid request');
  }
  return {
    ...(cursor === undefined ? {} : { cursor: cursor as string }),
    ...(limit === undefined ? {} : { limit }),
  };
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
    // Without `use`, what can be done with a picked folder, and what one
    // in use already holds; with it, that is done, once the person said
    // so. A folder in use already is opened with what they chose where
    // this Mac and the folder differ, and its password if it was typed.
    defineMethod({
      name: 'folder.choose',
      scope: 'settings',
      params: checkChosen,
      run: (_ctx, { path, use, ...chosen }) => {
        const open = openOf(chosen);
        return open ? folder.choose(path, use, open) : folder.choose(path, use);
      },
    }),
    // The folder names another Mac, and the person said to use it here,
    // with what they chose where this Mac and the folder differ.
    defineMethod({
      name: 'folder.useHere',
      scope: 'settings',
      params: checkUseHere,
      run: (_ctx, chosen) => {
        const open = openOf(chosen);
        return open ? folder.useHere(open) : folder.useHere();
      },
    }),
    defineMethod({
      name: 'folder.setPassword',
      scope: 'settings',
      params: checkNewPassword,
      run: (_ctx, { password, current }) =>
        current === undefined
          ? folder.setPassword(password)
          : folder.setPassword(password, current),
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
    // Where the folder was before it was moved, which the move left whole:
    // put in the Trash, or kept and no longer offered. Neither takes a
    // path: only the place the core noted itself can go.
    defineMethod({
      name: 'folder.trashOld',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.trashOld(),
    }),
    defineMethod({
      name: 'folder.keepOld',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.keepOld(),
    }),
    defineMethod({
      name: 'folder.stop',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.stop(),
    }),
    // What this Mac still needs, a page at a time, each with its button;
    // nothing on it is done until the person presses one.
    defineMethod({
      name: 'folder.stillNeeded',
      scope: 'settings',
      params: checkStillNeeded,
      run: (_ctx, { cursor, limit }) => folder.stillNeeded(cursor, limit),
    }),
    // Try Again, for an update of the folder that didn't finish.
    defineMethod({
      name: 'folder.updateAgain',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.updateAgain(),
    }),
    // Put Back, for the copy from before an update this Mac keeps.
    defineMethod({
      name: 'folder.putBack',
      scope: 'settings',
      params: (raw) => fields(raw, []),
      run: () => folder.putBack(),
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
