// Settings › Storage as methods: what the app keeps on this computer, and
// clearing it, under `storage`, which no AI app may hold. What the app's
// window keeps for itself (its caches, cookies and page data) is the app's
// to clear, not a method's: the core has no window. So a method refuses
// those items, and Erase All here clears everything else; the app clears its
// own afterwards, page data last, as that reloads the window.
//
// Erase All, and clearing anything the Offlane folder holds a copy of (a
// Reset), let go of the folder first: otherwise its copy would bring back
// what was cleared at the next comparison, or be written over by it. The
// caller says whether the folder's own part goes to the Trash too; keeping
// it is the default, so a face that doesn't ask keeps it.
//
// Where an item is, for Show in Finder, is a path, so it is asked for under
// `files.tokens` too. No Electron import, so the core can carry it as it is.
import path from 'node:path';

import {
  eraseSteps,
  type FolderInUse,
  type FolderOnErase,
  reachesTheFolder,
  readFolderOnErase,
} from '../../shared/folder/keptOut';
import { SUPPORT } from '../../shared/folder/layout';
import {
  isStorageItemId,
  type StorageItemId,
  type StorageReport,
} from '../../shared/storage';
import { ScriptsNotMoved } from '../folder/scripts';
import { defineMethod } from '../api/method';
import type { Registry } from '../api/registry';
import type { StorageInventory } from '../storage/inventory';
import { holds } from './jobs';

export type StorageMethodsDeps = {
  storage: Pick<
    StorageInventory,
    'report' | 'clearable' | 'clear' | 'eraseAll' | 'revealPath'
  >;
  /** What Erase All also removes that isn't in the data folder: the
   *  launcher's secret in the Keychain, in a packaged core. */
  eraseElsewhere?: () => Promise<void>;
  /** Removes what usage sharing keeps, the person's answer included. Its
   *  owner does it, so it also stops and forgets what it holds in memory. */
  eraseUsage?: () => Promise<void>;
  /** Signs the person out of their Offlane account on this Mac and removes
   *  what was kept of it. The account itself stays. */
  eraseAccount?: () => Promise<void>;
  /** The Offlane folder in use, which is let go of before anything it
   *  holds a copy of is erased. None is in use without it. */
  offlaneFolder?: {
    now(): FolderInUse | null;
    stopUsing(): Promise<void>;
    /** Moves a folder to the Trash. */
    trash(dir: string): Promise<void>;
  };
};

/** Said when the folder couldn't be let go of, and so nothing was erased. */
export const FOLDER_NOT_STOPPED =
  'Offlane couldn’t stop using its folder, so nothing was cleared. Try again.';

/** Said when the scripts in the folder couldn't be copied back out of it,
 *  and so it is still used and nothing was erased. */
export const SCRIPTS_NOT_COPIED =
  'Your scripts couldn’t be copied out of the Offlane folder, so it’s still in use and nothing was cleared. Try again.';

/** Said after a Reset let go of the folder, which keeps its copy. */
export const FOLDER_LET_GO_KEPT =
  'Offlane no longer uses its folder. The folder keeps its copy.';

/** Said after a Reset let go of the folder and sent its part to the Trash. */
export const FOLDER_LET_GO_TRASHED =
  'Offlane no longer uses its folder, and the folder’s support folder is in the Trash.';

/** Said when the folder's own part couldn't go to the Trash. */
export const SUPPORT_NOT_TRASHED =
  'The Offlane folder’s support folder couldn’t be moved to the Trash. It’s no longer used, and you can remove it yourself.';

/**
 * Lets go of the Offlane folder before something it holds a copy of is
 * cleared, as the person chose; nothing happens for what it holds none
 * of, or when none is in use. Throws, and nothing should be cleared, when
 * it couldn't be let go of. Gives the failure to pass on after clearing,
 * if its own part couldn't go to the Trash.
 */
async function letGoOfFolder(
  folder: StorageMethodsDeps['offlaneFolder'],
  reaches: boolean,
  choice: FolderOnErase,
): Promise<Error | null> {
  const inUse = folder?.now() ?? null;
  const steps = eraseSteps(reaches, inUse !== null, choice);
  if (!folder || !inUse || !steps.stop) return null;
  try {
    await folder.stopUsing();
  } catch (error) {
    throw new Error(
      error instanceof ScriptsNotMoved
        ? SCRIPTS_NOT_COPIED
        : FOLDER_NOT_STOPPED,
    );
  }
  if (!steps.trashSupport) return null;
  try {
    await folder.trash(path.join(inUse.root, SUPPORT));
    return null;
  } catch {
    return new Error(SUPPORT_NOT_TRASHED);
  }
}

/** What the app's window keeps, which the app clears itself, in the order
 *  Erase All clears them: page data last, as it reloads the window. */
export const APP_STORAGE_ITEMS = [
  'web-cache',
  'electron',
  'page-data',
] as const satisfies readonly StorageItemId[];

/** Whether an item is the app's window's own, which no method clears. */
export const isAppStorageItem = (id: StorageItemId): boolean =>
  (APP_STORAGE_ITEMS as readonly StorageItemId[]).includes(id);

/** Methods that take nothing refuse anything but nothing or `{}`. */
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

/** An item a caller names, which is untrusted. */
export function checkStorageItem(raw: unknown): { id: StorageItemId } {
  const id = (raw as { id?: unknown } | null | undefined)?.id;
  if (!isStorageItemId(id)) throw new Error('Unknown storage item');
  return { id };
}

/** An item to clear, and what becomes of the Offlane folder; keeping it
 *  unless the caller says. */
export function checkClear(raw: unknown): {
  id: StorageItemId;
  folder: FolderOnErase;
} {
  const { id } = checkStorageItem(raw);
  const folder = readFolderOnErase(
    (raw as { folder?: unknown } | null | undefined)?.folder,
  );
  return { id, folder };
}

/** What Erase All is asked with: nothing, or what becomes of the Offlane
 *  folder. Anything else is refused. */
export function checkEraseAll(raw: unknown): { folder: FolderOnErase } {
  if (raw === undefined || raw === null) return { folder: 'keep' };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid request');
  }
  const keys = Object.keys(raw);
  if (keys.some((key) => key !== 'folder')) throw new Error('Invalid request');
  return { folder: readFolderOnErase((raw as { folder?: unknown }).folder) };
}

/** Adds the storage methods to `registry`. */
export function addStorageMethods(
  registry: Registry,
  deps: StorageMethodsDeps,
): void {
  const { storage } = deps;

  registry.add(
    defineMethod({
      name: 'storage.report',
      scope: 'storage',
      params: none,
      run: (): Promise<StorageReport> => storage.report(),
    }),
  );

  registry.add(
    defineMethod({
      name: 'storage.clear',
      scope: 'storage',
      params: checkClear,
      run: async (_ctx, { id, folder }): Promise<StorageReport> => {
        if (isAppStorageItem(id)) {
          throw new Error('This is cleared by the app’s window.');
        }
        // Refused before the folder is let go of: an item that can't be
        // cleared must not stop the folder, or send its part to the Trash.
        if (!storage.clearable(id)) {
          throw new Error('This can’t be cleared from here.');
        }
        const reaches = reachesTheFolder(id);
        const steps = eraseSteps(
          reaches,
          (deps.offlaneFolder?.now() ?? null) !== null,
          folder,
        );
        const trashFailed = await letGoOfFolder(
          deps.offlaneFolder,
          reaches,
          folder,
        );
        const cleared = await storage.clear(id);
        if (trashFailed) throw trashFailed;
        const report = await storage.report();
        // What to tell the person besides: what became of the folder, as
        // they chose, or what the item's clearing said.
        const note = steps.stop
          ? steps.trashSupport
            ? FOLDER_LET_GO_TRASHED
            : FOLDER_LET_GO_KEPT
          : cleared;
        return note ? { ...report, note } : report;
      },
    }),
  );

  // Every item that can be cleared but the person's own files and the
  // app's window's, then what is kept outside the data folder, then what
  // usage sharing keeps and the session of the person's account: each is tried even if one fails, and the first failure is thrown. The app
  // clears its own after this, and then asks for the report.
  registry.add(
    defineMethod({
      name: 'storage.eraseAll',
      scope: 'storage',
      params: checkEraseAll,
      run: async (_ctx, { folder }): Promise<void> => {
        // The folder first: if it can't be let go of, nothing is erased.
        let failure: unknown = await letGoOfFolder(
          deps.offlaneFolder,
          true,
          folder,
        );
        try {
          await storage.eraseAll(APP_STORAGE_ITEMS);
        } catch (error) {
          failure ??= error;
        }
        try {
          await deps.eraseElsewhere?.();
        } catch (error) {
          failure ??= error;
        }
        try {
          await deps.eraseUsage?.();
        } catch (error) {
          failure ??= error;
        }
        try {
          await deps.eraseAccount?.();
        } catch (error) {
          failure ??= error;
        }
        if (failure) throw failure;
      },
    }),
  );

  // Where Show in Finder goes for an item. A path, so only for a caller
  // that holds `storage` as well.
  registry.add(
    defineMethod({
      name: 'storage.revealPath',
      scope: 'files.tokens',
      params: checkStorageItem,
      run: (ctx, { id }): Promise<string | null> => {
        if (!holds(ctx, 'storage')) throw new Error('Forbidden');
        return storage.revealPath(id);
      },
    }),
  );
}
