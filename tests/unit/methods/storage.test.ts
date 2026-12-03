// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../main/api/method';
import { Registry } from '../../../main/api/registry';
import {
  addStorageMethods,
  APP_STORAGE_ITEMS,
  isAppStorageItem,
  type StorageMethodsDeps,
} from '../../../main/methods/storage';
import { StorageInventory } from '../../../main/storage/inventory';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import type { StorageItemId, StorageReport } from '../../../shared/storage';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'storage-methods-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app' ? localOwner(1) : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
// Handed every scope by mistake: the registry must still refuse what a
// grant may never hold.
const grant = context(
  { kind: 'grant', grant: 'g1', name: 'An AI App' },
  new Set(scopes),
);
const launcher = context({ kind: 'launcher' }, new Set(scopes));

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

const report: StorageReport = { dataFolder: '~/Data', total: 0, items: [] };

/** Methods over an inventory that notes what it is asked. */
function made() {
  const asked: string[] = [];
  const storage: StorageMethodsDeps['storage'] = {
    report: async () => {
      asked.push('report');
      return report;
    },
    clear: async (id) => void asked.push(`clear ${id}`),
    eraseAll: async (except = []) =>
      void asked.push(`eraseAll except ${except.join(',')}`),
    revealPath: async (id) => {
      asked.push(`reveal ${id}`);
      return path.join(dir, id);
    },
  };
  const registry = new Registry({ hidden: [dir] });
  addStorageMethods(registry, { storage });
  return { registry, asked };
}

describe('storage as methods', () => {
  test('the app reads, clears and erases what the core keeps', async () => {
    const { registry, asked } = made();
    assert.deepEqual(
      value(await registry.call('storage.report', app, undefined)),
      report,
    );
    assert.deepEqual(
      value(await registry.call('storage.clear', app, { id: 'history' })),
      report,
    );
    value(await registry.call('storage.eraseAll', app, {}));
    assert.equal(
      value(await registry.call('storage.revealPath', app, { id: 'toolkits' })),
      path.join(dir, 'toolkits'),
    );
    assert.deepEqual(asked, [
      'report',
      'clear history',
      'report',
      `eraseAll except ${APP_STORAGE_ITEMS.join(',')}`,
      'reveal toolkits',
    ]);
  });

  test('what the window keeps is the app’s to clear, not a method’s', async () => {
    const { registry, asked } = made();
    for (const id of APP_STORAGE_ITEMS) {
      assert.ok(isAppStorageItem(id));
      const refused = errorOf(
        await registry.call('storage.clear', app, { id }),
      );
      assert.equal(refused.code, errorCodes.failed);
    }
    assert.deepEqual(asked, []);
    assert.ok(!isAppStorageItem('history'));
    // Page data last, as clearing it reloads the window.
    assert.equal(APP_STORAGE_ITEMS.at(-1), 'page-data');
  });

  test('an AI app or a launcher may do none of it', async () => {
    const { registry, asked } = made();
    for (const caller of [grant, launcher]) {
      for (const [name, params] of [
        ['storage.report', undefined],
        ['storage.clear', { id: 'history' }],
        ['storage.eraseAll', undefined],
        ['storage.revealPath', { id: 'history' }],
      ] as const) {
        assert.equal(
          errorOf(await registry.call(name, caller, params)).code,
          errorCodes.forbidden,
          name,
        );
      }
    }
    assert.deepEqual(asked, []);
  });

  test('where an item is needs storage as well as files.tokens', async () => {
    const { registry, asked } = made();
    const tokensOnly = context({ kind: 'app' }, new Set(['files.tokens']));
    const refused = errorOf(
      await registry.call('storage.revealPath', tokensOnly, { id: 'history' }),
    );
    assert.equal(refused.code, errorCodes.failed);
    const storageOnly = context({ kind: 'app' }, new Set(['storage']));
    assert.equal(
      errorOf(
        await registry.call('storage.revealPath', storageOnly, {
          id: 'history',
        }),
      ).code,
      errorCodes.forbidden,
    );
    assert.deepEqual(asked, []);
  });

  test('an unknown item, or anything extra, is refused', async () => {
    const { registry, asked } = made();
    for (const [name, params] of [
      ['storage.clear', { id: 'everything' }],
      ['storage.clear', { id: '../launcher' }],
      ['storage.clear', 'history'],
      ['storage.clear', undefined],
      ['storage.revealPath', { id: '/etc' }],
      ['storage.report', { id: 'history' }],
      ['storage.eraseAll', { everything: true }],
      ['storage.eraseAll', [1]],
    ] as const) {
      assert.equal(
        errorOf(await registry.call(name, app, params)).code,
        errorCodes.badParams,
        `${name} ${JSON.stringify(params)}`,
      );
    }
    assert.deepEqual(asked, []);
  });

  test('Erase All leaves the items it is told to, and the person’s files', async () => {
    const cleared: StorageItemId[] = [];
    const action = (id: StorageItemId) => () => void cleared.push(id);
    const inventory = new StorageInventory({
      userData: dir,
      home: dir,
      saveFolder: () => dir,
      savedFiles: () => [],
      systemFiles: [],
      actions: {
        'saved-files': action('saved-files'),
        history: () => {
          cleared.push('history');
          throw new Error('History is busy');
        },
        'web-cache': action('web-cache'),
        settings: action('settings'),
        'page-data': action('page-data'),
      },
    });
    await assert.rejects(inventory.eraseAll(APP_STORAGE_ITEMS), {
      message: 'History is busy',
    });
    assert.deepEqual(cleared, ['history', 'settings']);
  });
});
