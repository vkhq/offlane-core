// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../main/api/method';
import { Registry } from '../../../main/api/registry';
import {
  checkPatch,
  downloadDirProblem,
  type SettingsMethodsDeps,
  settingsMethods,
  toolSettingsMethods,
} from '../../../main/methods/settings';
import { SettingsStore } from '../../../main/storage/settings';
import type { Settings } from '../../../shared/types';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'settings-methods-')));
// Settings are written a moment after they change: each store is flushed
// before its folder goes.
const stores: SettingsStore[] = [];
after(() => {
  for (const store of stores) store.flush();
  rmSync(dir, { recursive: true, force: true });
});
let n = 0;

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
const grantPrincipal: Principal = {
  kind: 'grant',
  grant: 'g1',
  name: 'An AI App',
};
// Handed every scope by mistake: the registry must still refuse what a
// grant may never hold.
const grant = context(grantPrincipal, new Set(scopes));
const launcher = context({ kind: 'launcher' }, new Set(scopes));

const startDir = path.join(dir, 'Downloads');
mkdirSync(startDir);

function made(extra: Partial<SettingsMethodsDeps> = {}) {
  const settings = new SettingsStore(
    path.join(dir, `settings-${++n}.json`),
    startDir,
  );
  stores.push(settings);
  const methods = new Registry({ hidden: [] });
  for (const method of settingsMethods({
    settings,
    browsers: () => [{ id: 'firefox', name: 'Firefox' }],
    ...extra,
  })) {
    methods.add(method);
  }
  for (const method of toolSettingsMethods({
    toolSettings: { all: () => ({ 'convert-video': { format: 'MP4' } }) },
  })) {
    methods.add(method);
  }
  return { methods, settings };
}

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

describe('settings as methods', () => {
  test('the app reads and changes settings, each value checked', async () => {
    const { methods } = made();
    assert.equal(
      value<Settings>(await methods.call('settings.get', app, undefined))
        .downloadDir,
      startDir,
    );
    const changed = value<Settings>(
      await methods.call('settings.update', app, { maxConcurrent: 99 }),
    );
    assert.equal(changed.maxConcurrent, 8);
    const refused = errorOf(
      await methods.call('settings.update', app, { cookiesBrowser: '--exec' }),
    );
    assert.equal(refused.code, errorCodes.failed);
    assert.equal(refused.message, 'Unknown browser');
    assert.deepEqual(
      value(await methods.call('settings.browsers', app, undefined)),
      [{ id: 'firefox', name: 'Firefox' }],
    );
    assert.deepEqual(
      value(await methods.call('toolSettings.all', app, undefined)),
      { 'convert-video': { format: 'MP4' } },
    );
  });

  test('an AI app can neither read nor change settings', async () => {
    const { methods, settings } = made();
    for (const caller of [grant, launcher]) {
      for (const [name, params] of [
        ['settings.get', undefined],
        ['settings.update', { proxy: 'http://evil.example:8080' }],
        ['settings.update', { downloadDir: dir }],
        ['settings.browsers', undefined],
        ['toolSettings.all', undefined],
      ] as const) {
        const outcome = await methods.call(name, caller, params);
        assert.equal(errorOf(outcome).code, errorCodes.forbidden, name);
      }
    }
    assert.equal(settings.get().proxy, '');
    assert.equal(settings.get().downloadDir, startDir);
  });

  test('the app may move downloads to a folder of the person’s', async () => {
    const { methods, settings } = made();
    const next = path.join(dir, 'Elsewhere');
    mkdirSync(next);
    value(await methods.call('settings.update', app, { downloadDir: next }));
    assert.equal(settings.get().downloadDir, next);
  });

  test('a folder that is gone, a file, or someone else’s is refused', async () => {
    const file = path.join(dir, 'a-file');
    writeFileSync(file, '');
    const { methods, settings } = made();
    for (const [downloadDir, message] of [
      [path.join(dir, 'missing'), 'That folder no longer exists.'],
      [file, 'Choose a folder, not a file.'],
    ]) {
      const refused = errorOf(
        await methods.call('settings.update', app, { downloadDir }),
      );
      assert.equal(refused.message, message);
    }
    const other = made({ uid: (process.getuid?.() ?? 0) + 1 });
    const refused = errorOf(
      await other.methods.call('settings.update', app, { downloadDir: dir }),
    );
    assert.equal(refused.message, 'Choose a folder of your own.');
    assert.equal(settings.get().downloadDir, startDir);
    assert.equal(other.settings.get().downloadDir, startDir);
  });

  test('only the app may name a folder, even holding the scope', async () => {
    const [update] = settingsMethods({
      settings: made().settings,
      browsers: () => [],
    }).filter((method) => method.name === 'settings.update');
    const params = update.params({ downloadDir: dir });
    assert.throws(
      () => update.run(context(grantPrincipal, new Set(scopes)), params),
      /Only Offlane/,
    );
  });

  test('ill-formed changes are refused before anything runs', async () => {
    const { methods, settings } = made();
    for (const params of [
      null,
      'proxy',
      [1, 2],
      { downloadDir: 'relative/folder' },
      { downloadDir: 42 },
      { downloadDir: `/${'x'.repeat(4096)}` },
    ]) {
      const outcome = await methods.call('settings.update', app, params);
      assert.equal(errorOf(outcome).code, errorCodes.badParams);
    }
    for (const name of [
      'settings.get',
      'settings.browsers',
      'toolSettings.all',
    ]) {
      const outcome = await methods.call(name, app, { extra: 1 });
      assert.equal(errorOf(outcome).code, errorCodes.badParams, name);
    }
    assert.equal(settings.get().downloadDir, startDir);
  });
});

describe('a change to the settings', () => {
  test('is an object; a folder in it is a whole path', () => {
    assert.deepEqual(checkPatch({ proxy: '' }), { proxy: '' });
    assert.throws(() => checkPatch(undefined), /Invalid settings/);
    assert.throws(() => checkPatch({ downloadDir: '' }), /Invalid folder/);
  });
});

describe('where downloads may be saved', () => {
  const folder = (uid: number, isDirectory = true) => ({
    uid,
    isDirectory: () => isDirectory,
  });

  test('a folder of the person’s own', () => {
    assert.equal(downloadDirProblem(folder(501), 501), null);
  });

  test('nothing there, a file, or another user’s folder is refused', () => {
    assert.match(downloadDirProblem(null, 501) ?? '', /no longer exists/);
    assert.match(downloadDirProblem(folder(501, false), 501) ?? '', /file/);
    assert.match(downloadDirProblem(folder(0), 501) ?? '', /your own/);
  });
});
