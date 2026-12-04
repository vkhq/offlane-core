// SPDX-License-Identifier: GPL-3.0-or-later
// The core itself as methods: only Offlane's own app may ask how it is, stop
// it or restart it, never an AI app or a launcher, even one handed the scope
// by mistake; the scope is checked before anything sent is read; and what is
// sent is checked before the core's life sees it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import type { CoreStatus, StopAnswer } from '../../../src/lifecycle';
import {
  addCoreMethods,
  forceParams,
  restartParams,
} from '../../../src/methods/core';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
const grant: Principal = { kind: 'grant', grant: 'grt_1', name: 'Claude' };

const status: CoreStatus = {
  version: '1.2.0',
  since: 1000,
  pid: 42,
  memory: 1,
  jobs: [],
  downloads: 0,
  connections: [],
  startedAtLogin: false,
  appOpenFailed: false,
};

function made(running = 0) {
  const asked: { force: boolean; restart?: boolean; whenIdle?: boolean }[] = [];
  const registry = new Registry({ hidden: [] });
  addCoreMethods(registry, {
    life: {
      status: () => status,
      stop: (options): StopAnswer => {
        asked.push(options);
        return running > 0 && !options.force
          ? { stopping: false, message: 'x', jobs: [] }
          : { stopping: true };
      },
    },
    restartWhenIdle: () => {
      asked.push({ force: false, whenIdle: true });
      return { stopping: true, whenIdle: true };
    },
  });
  return { registry, asked };
}

describe('the core as methods', () => {
  test('are these three, each needing core.control', async () => {
    const { registry } = made();
    assert.deepEqual(registry.names(), [
      'core.restart',
      'core.status',
      'core.stop',
    ]);
    // With every scope but core.control, the app itself is refused.
    const without = context(
      { kind: 'app' },
      new Set(scopes.filter((scope) => scope !== 'core.control')),
    );
    for (const name of registry.names()) {
      const outcome = await registry.call(name, without, {});
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
  });

  test('let the app ask how the core is, stop it and restart it', async () => {
    const { registry, asked } = made();
    assert.deepEqual(await registry.call('core.status', app, undefined), {
      result: status,
    });
    assert.deepEqual(await registry.call('core.stop', app, {}), {
      result: { stopping: true },
    });
    assert.deepEqual(
      await registry.call('core.restart', app, { force: true }),
      { result: { stopping: true } },
    );
    assert.deepEqual(asked, [{ force: false }, { force: true, restart: true }]);
  });

  test('let the app restart the core once the work under way has ended', async () => {
    const { registry, asked } = made(2);
    assert.deepEqual(
      await registry.call('core.restart', app, { whenIdle: true }),
      { result: { stopping: true, whenIdle: true } },
    );
    // Not the restart that is refused while jobs run.
    assert.deepEqual(asked, [{ force: false, whenIdle: true }]);
  });

  test('stopping while jobs run is refused unless forced', async () => {
    const { registry } = made(2);
    const outcome = await registry.call('core.stop', app, {});
    assert.ok('result' in outcome);
    assert.equal((outcome.result as StopAnswer).stopping, false);
    const forced = await registry.call('core.stop', app, { force: true });
    assert.deepEqual(forced, { result: { stopping: true } });
  });

  test('refuse an AI app and a launcher, even one handed every scope', async () => {
    const { registry, asked } = made();
    const callers = [
      context(grant),
      context(grant, new Set(scopes)),
      context({ kind: 'launcher' }),
      context({ kind: 'launcher' }, new Set(scopes)),
    ];
    for (const caller of callers) {
      for (const name of registry.names()) {
        // Even with params that would be refused, the scope comes first.
        for (const params of [{}, { force: 'yes' }, { whenIdle: true }]) {
          const outcome = await registry.call(name, caller, params);
          assert.ok('error' in outcome, name);
          assert.equal(outcome.error.code, errorCodes.forbidden, name);
        }
      }
    }
    assert.deepEqual(asked, []);
  });

  test('check what is sent before anything is done', async () => {
    const { registry, asked } = made();
    for (const params of [
      { force: 'yes' },
      { force: 1 },
      { force: true, now: true },
      [],
      'stop',
      7,
      new Date(),
      { whenIdle: 'yes' },
    ]) {
      for (const name of ['core.stop', 'core.restart']) {
        const outcome = await registry.call(name, app, params);
        assert.ok('error' in outcome, JSON.stringify(params));
        assert.equal(outcome.error.code, errorCodes.badParams);
        assert.equal(outcome.error.message, 'Invalid request.');
      }
    }
    // Waiting for the jobs, and stopping them, can't both be meant; nor does
    // a stop wait.
    for (const [name, params] of [
      ['core.restart', { force: true, whenIdle: true }],
      ['core.stop', { whenIdle: true }],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.badParams);
    }
    const extra = await registry.call('core.status', app, { all: true });
    assert.ok('error' in extra);
    assert.equal(extra.error.code, errorCodes.badParams);
    assert.deepEqual(asked, []);
    assert.deepEqual(forceParams(undefined), { force: false });
    assert.deepEqual(forceParams(null), { force: false });
    assert.deepEqual(forceParams({ force: true }), { force: true });
    assert.deepEqual(restartParams(undefined), {
      force: false,
      whenIdle: false,
    });
    assert.deepEqual(restartParams({ whenIdle: true }), {
      force: false,
      whenIdle: true,
    });
  });
});
