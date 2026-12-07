// Settings › Storage as methods: what the app keeps on this computer, and
// clearing it, under `storage`, which no AI app may hold. What the app's
// window keeps for itself (its caches, cookies and page data) is the app's
// to clear, not a method's: the core has no window. So a method refuses
// those items, and Erase All here clears everything else; the app clears its
// own afterwards, page data last, as that reloads the window.
//
// Where an item is, for Show in Finder, is a path, so it is asked for under
// `files.tokens` too. No Electron import, so the core can carry it as it is.
import {
  isStorageItemId,
  type StorageItemId,
  type StorageReport,
} from '../../shared/storage';
import { defineMethod } from '../api/method';
import type { Registry } from '../api/registry';
import type { StorageInventory } from '../storage/inventory';
import { holds } from './jobs';

export type StorageMethodsDeps = {
  storage: Pick<
    StorageInventory,
    'report' | 'clear' | 'eraseAll' | 'revealPath'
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
};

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
      params: checkStorageItem,
      run: async (_ctx, { id }): Promise<StorageReport> => {
        if (isAppStorageItem(id)) {
          throw new Error('This is cleared by the app’s window.');
        }
        await storage.clear(id);
        return storage.report();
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
      params: none,
      run: async (): Promise<void> => {
        let failure: unknown = null;
        try {
          await storage.eraseAll(APP_STORAGE_ITEMS);
        } catch (error) {
          failure = error;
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
