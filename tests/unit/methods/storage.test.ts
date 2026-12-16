// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';
import { ScriptsNotMoved } from '../../../src/folder/scripts';
import {
  addStorageMethods,
  APP_STORAGE_ITEMS,
  FOLDER_NOT_STOPPED,
  SCRIPTS_NOT_COPIED,
  isAppStorageItem,
  type StorageMethodsDeps,
  SUPPORT_NOT_TRASHED,
} from '../../../src/methods/storage';
import { StorageInventory } from '../../../src/storage/inventory';
import { eraseUsage, turnUsageOn, usageDir } from '../../../src/usage/consent';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import type { StorageItemId, StorageReport } from '../../../shared/storage';
import { CLEARED_IN_FOLDER } from '../../../shared/folder/history';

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
const unclearable = new Set<StorageItemId>(['scripts', 'signatures']);

function made(over: Partial<StorageMethodsDeps> = {}) {
  const asked: string[] = [];
  const storage: StorageMethodsDeps['storage'] = {
    report: async () => {
      asked.push('report');
      return report;
    },
    // As the core's own: the person's scripts and signatures are never
    // cleared from here.
    clearable: (id) => !unclearable.has(id),
    clear: async (id) => {
      if (unclearable.has(id)) {
        throw new Error('This can’t be cleared from here.');
      }
      asked.push(`clear ${id}`);
    },
    eraseAll: async (except = []) =>
      void asked.push(`eraseAll except ${except.join(',')}`),
    revealPath: async (id) => {
      asked.push(`reveal ${id}`);
      return path.join(dir, id);
    },
  };
  const registry = new Registry({ hidden: [dir] });
  addStorageMethods(registry, { storage, ...over });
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

  test('Erase All also replaces the launcher’s secret kept outside the data folder', async () => {
    const elsewhere: string[] = [];
    const { registry, asked } = made({
      eraseElsewhere: async () => void elsewhere.push('replaced'),
    });
    value(await registry.call('storage.eraseAll', app, {}));
    assert.deepEqual(asked, [`eraseAll except ${APP_STORAGE_ITEMS.join(',')}`]);
    assert.deepEqual(elsewhere, ['replaced']);
    // Clearing one item leaves it alone.
    value(await registry.call('storage.clear', app, { id: 'launcher' }));
    assert.deepEqual(elsewhere, ['replaced']);
    // Nor can anything but the app reach it.
    for (const who of [grant, launcher]) {
      errorOf(await registry.call('storage.eraseAll', who, {}));
    }
    assert.deepEqual(elsewhere, ['replaced']);
  });

  test('Erase All removes everything usage sharing keeps, the answer too', async () => {
    const usage = usageDir(path.join(dir, 'erase-usage'));
    await turnUsageOn(usage);
    writeFileSync(path.join(usage, 'queue.jsonl'), '{}\n');
    const { registry } = made({ eraseUsage: () => eraseUsage(usage) });
    // Clearing one item leaves it alone, and only the app may erase.
    value(await registry.call('storage.clear', app, { id: 'history' }));
    for (const who of [grant, launcher]) {
      errorOf(await registry.call('storage.eraseAll', who, {}));
    }
    assert.ok(existsSync(path.join(usage, 'queue.jsonl')));
    value(await registry.call('storage.eraseAll', app, {}));
    assert.ok(!existsSync(usage));
    assert.ok(existsSync(path.dirname(usage)));
  });

  test('Erase All still removes usage data when something before it fails', async () => {
    const usage = usageDir(path.join(dir, 'erase-usage-after-failure'));
    mkdirSync(usage, { recursive: true });
    const { registry } = made({
      eraseElsewhere: async () => {
        throw new Error('The Keychain couldn’t do what was asked.');
      },
      eraseUsage: () => eraseUsage(usage),
    });
    errorOf(await registry.call('storage.eraseAll', app, {}));
    assert.ok(!existsSync(usage));
    // And its own failure is said.
    const failing = made({
      eraseUsage: async () => {
        throw new Error('Usage data couldn’t be removed.');
      },
    });
    assert.equal(
      errorOf(await failing.registry.call('storage.eraseAll', app, {})).code,
      errorCodes.failed,
    );
  });

  test('Erase All tries both, whichever fails, and says the first failure', async () => {
    const failing = made({
      eraseElsewhere: async () => {
        throw new Error('The Keychain couldn’t do what was asked.');
      },
    });
    const refused = errorOf(
      await failing.registry.call('storage.eraseAll', app, {}),
    );
    assert.equal(refused.code, errorCodes.failed);
    assert.equal(failing.asked.length, 1);

    // The inventory failing still lets the secret be replaced.
    let reached = false;
    const broken = new Registry({ hidden: [dir] });
    addStorageMethods(broken, {
      storage: {
        report: async () => report,
        clearable: () => true,
        clear: async () => {},
        eraseAll: async () => {
          throw new Error('A file couldn’t be removed.');
        },
        revealPath: async () => null,
      },
      eraseElsewhere: async () => void (reached = true),
    });
    errorOf(await broken.call('storage.eraseAll', app, {}));
    assert.ok(reached);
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

  test('a clear’s note is passed on with the report', async () => {
    const { registry } = made({
      storage: {
        report: async () => report,
        clearable: () => true,
        clear: async (id) =>
          id === 'history' ? CLEARED_IN_FOLDER : undefined,
        eraseAll: async () => {},
        revealPath: async () => dir,
      },
    });
    assert.deepEqual(
      value(await registry.call('storage.clear', app, { id: 'history' })),
      { ...report, note: CLEARED_IN_FOLDER },
    );
    assert.deepEqual(
      value(await registry.call('storage.clear', app, { id: 'toolkits' })),
      report,
    );
  });

  test('the inventory gives the note an item’s clearing gave', async () => {
    const inventory = new StorageInventory({
      userData: dir,
      home: dir,
      saveFolder: () => dir,
      savedFiles: () => [],
      systemFiles: [],
      actions: {
        history: () => ({ note: CLEARED_IN_FOLDER }),
        'web-cache': async () => {},
      },
    });
    assert.equal(await inventory.clear('history'), CLEARED_IN_FOLDER);
    assert.equal(await inventory.clear('web-cache'), undefined);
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

describe('the Offlane folder when erasing or resetting', () => {
  /** Methods beside a made-up Offlane folder in use, noting each step in
   *  the order it is taken. */
  async function withFolder(stop: () => Promise<void> = async () => {}) {
    const root = path.join(mkdtempSync(path.join(dir, 'offlane-')), 'Offlane');
    mkdirSync(path.join(root, 'support'), { recursive: true });
    const inUse = new OfflaneFolderInUse();
    // Every step, the folder's and the clearing's, in the order taken.
    const steps: string[] = [];
    await inUse.use(root, async () => {
      steps.push('stop');
      await stop();
    });
    let trashFails = false;
    const { registry, asked } = made({
      offlaneFolder: {
        now: () => inUse.now(),
        stopUsing: () => inUse.stopUsing(),
        trash: async (folder) => {
          if (trashFails) throw new Error(`no Trash for ${folder}`);
          steps.push(`trash ${path.relative(root, folder)}`);
        },
      },
    });
    const seen = asked.push.bind(asked);
    asked.push = (...more: string[]) => {
      steps.push(...more.filter((one) => one !== 'report'));
      return seen(...more);
    };
    const order = () => [...steps];
    const folderSteps = () =>
      steps.filter((one) => one === 'stop' || one.startsWith('trash'));
    const cleared = () => asked.filter((one) => one !== 'report');
    return {
      root,
      inUse,
      registry,
      steps,
      cleared,
      folderSteps,
      order,
      failTrash: () => {
        trashFails = true;
      },
    };
  }

  test('Erase All lets go of the folder first, and keeps it by default', async () => {
    const t = await withFolder();
    value(await t.registry.call('storage.eraseAll', app, {}));
    assert.deepEqual(t.order(), [
      'stop',
      `eraseAll except ${APP_STORAGE_ITEMS.join(',')}`,
    ]);
    assert.equal(t.inUse.now(), null);
    assert.ok(existsSync(path.join(t.root, 'support')));
  });

  test('asked to, Erase All moves its support folder to the Trash', async () => {
    const t = await withFolder();
    value(await t.registry.call('storage.eraseAll', app, { folder: 'too' }));
    assert.deepEqual(t.folderSteps(), ['stop', 'trash support']);
    assert.equal(t.inUse.now(), null);
  });

  test('a Reset of what the folder holds lets go of it too', async () => {
    const t = await withFolder();
    value(
      await t.registry.call('storage.clear', app, {
        id: 'launcher',
        folder: 'too',
      }),
    );
    assert.deepEqual(t.order(), ['stop', 'trash support', 'clear launcher']);
  });

  test('clearing what the folder holds none of leaves it in use', async () => {
    const t = await withFolder();
    for (const id of ['toolkits', 'lookups', 'download-list']) {
      value(await t.registry.call('storage.clear', app, { id, folder: 'too' }));
    }
    assert.deepEqual(t.folderSteps(), []);
    assert.notEqual(t.inUse.now(), null);
  });

  test('if it can’t be let go of, nothing is cleared', async () => {
    const t = await withFolder(() => Promise.reject(new Error('disk hung')));
    const erased = errorOf(
      await t.registry.call('storage.eraseAll', app, { folder: 'too' }),
    );
    assert.equal(erased.message, FOLDER_NOT_STOPPED);
    const cleared = errorOf(
      await t.registry.call('storage.clear', app, { id: 'history' }),
    );
    assert.equal(cleared.message, FOLDER_NOT_STOPPED);
    assert.deepEqual(t.cleared(), []);
    assert.notEqual(t.inUse.now(), null);
  });

  test('scripts are copied back out of the folder before it is let go of', async () => {
    const t = await withFolder();
    t.inUse.beforeStopping(async () => {
      t.steps.push('copy scripts back');
    });
    value(await t.registry.call('storage.eraseAll', app, { folder: 'too' }));
    assert.deepEqual(t.order().slice(0, 3), [
      'copy scripts back',
      'stop',
      'trash support',
    ]);
    assert.equal(t.inUse.now(), null);
  });

  test('if scripts can’t be copied back, it is said plainly and nothing is cleared', async () => {
    const t = await withFolder();
    t.inUse.beforeStopping(() =>
      Promise.reject(new ScriptsNotMoved('Your scripts couldn’t be copied.')),
    );
    for (const call of [
      () => t.registry.call('storage.eraseAll', app, { folder: 'too' }),
      () => t.registry.call('storage.clear', app, { id: 'launcher' }),
    ]) {
      const error = errorOf(await call());
      assert.equal(error.message, SCRIPTS_NOT_COPIED);
      assert.ok(!error.message.includes('/'));
    }
    // Never stopped, so still in use, and nothing of it went.
    assert.deepEqual(t.order(), []);
    assert.notEqual(t.inUse.now(), null);
  });

  test('a Trash that fails is said, after everything else is cleared', async () => {
    const t = await withFolder();
    t.failTrash();
    const erased = errorOf(
      await t.registry.call('storage.eraseAll', app, { folder: 'too' }),
    );
    assert.equal(erased.message, SUPPORT_NOT_TRASHED);
    assert.ok(!erased.message.includes('/'));
    assert.deepEqual(t.cleared(), [
      `eraseAll except ${APP_STORAGE_ITEMS.join(',')}`,
    ]);
    assert.equal(t.inUse.now(), null);
  });

  test('a choice that isn’t one of the two is refused before anything', async () => {
    const t = await withFolder();
    for (const folder of ['yes', true, 1, 'TOO']) {
      errorOf(await t.registry.call('storage.eraseAll', app, { folder }));
      errorOf(
        await t.registry.call('storage.clear', app, {
          id: 'history',
          folder,
        }),
      );
    }
    errorOf(await t.registry.call('storage.eraseAll', app, { other: 1 }));
    errorOf(await t.registry.call('storage.eraseAll', app, ['too']));
    assert.deepEqual(t.order(), []);
    assert.notEqual(t.inUse.now(), null);
  });

  test('an item that can’t be cleared leaves the folder as it was', async () => {
    const t = await withFolder();
    for (const id of ['scripts', 'signatures']) {
      errorOf(
        await t.registry.call('storage.clear', app, { id, folder: 'too' }),
      );
    }
    assert.deepEqual(t.folderSteps(), []);
    assert.notEqual(t.inUse.now(), null);
  });

  test('with no folder in use, nothing is asked of one', async () => {
    const t = await withFolder();
    await t.inUse.stopUsing();
    t.steps.length = 0;
    value(await t.registry.call('storage.eraseAll', app, { folder: 'too' }));
    assert.deepEqual(t.folderSteps(), []);
  });
});
