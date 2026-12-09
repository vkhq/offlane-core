// SPDX-License-Identifier: GPL-3.0-or-later
// The core itself as methods: only Offlane's own app may ask how it is, stop
// it or restart it, and only the app and the launcher may quit it, never an
// AI app, even one handed the scope by mistake; the scope is checked before
// anything sent is read; quitting checks its caller again itself; and what is
// sent is checked before the core's life sees it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import type {
  CoreStatus,
  QuitAnswer,
  StopAnswer,
} from '../../../src/lifecycle';
import {
  addCoreMethods,
  coreMethods,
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
const launcher = context({ kind: 'launcher' });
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

type Asked = {
  force: boolean;
  restart?: boolean;
  whenIdle?: boolean;
  quit?: boolean;
};

/** The core's methods over a life that records what it is asked, with
 *  `running` tool jobs and `downloading` downloads under way. */
function made(running = 0, downloading = 0) {
  const asked: Asked[] = [];
  const deps = {
    life: {
      status: () => status,
      stop: (options: { force: boolean; restart?: boolean }): StopAnswer => {
        asked.push(options);
        return running > 0 && !options.force
          ? { stopping: false, message: 'x', jobs: [] }
          : { stopping: true };
      },
      quit: ({ force }: { force: boolean }): QuitAnswer => {
        asked.push({ force, quit: true });
        return (running > 0 || downloading > 0) && !force
          ? { stopped: false, jobs: running, downloads: downloading }
          : { stopped: true };
      },
    },
    restartWhenIdle: (): StopAnswer => {
      asked.push({ force: false, whenIdle: true });
      return { stopping: true, whenIdle: true };
    },
  };
  const registry = new Registry({ hidden: [] });
  addCoreMethods(registry, deps);
  return { registry, asked, deps };
}

describe('the core as methods', () => {
  test('are these four: quitting needs the launcher scope, the rest core.control', async () => {
    const { registry, deps } = made();
    assert.deepEqual(registry.names(), [
      'core.quit',
      'core.restart',
      'core.status',
      'core.stop',
    ]);
    assert.deepEqual(
      Object.fromEntries(
        coreMethods(deps).map((method) => [method.name, method.scope]),
      ),
      {
        'core.status': 'core.control',
        'core.stop': 'core.control',
        'core.restart': 'core.control',
        'core.quit': 'launcher',
      },
    );
    // With every scope but the one a method needs, the app itself is
    // refused it.
    for (const [name, needs] of [
      ['core.status', 'core.control'],
      ['core.stop', 'core.control'],
      ['core.restart', 'core.control'],
      ['core.quit', 'launcher'],
    ] as const) {
      const without = context(
        { kind: 'app' },
        new Set(scopes.filter((scope) => scope !== needs)),
      );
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

  test('let the app quit the core: at once with nothing under way', async () => {
    const { registry, asked } = made();
    for (const params of [undefined, {}, { force: false }, { force: true }]) {
      assert.deepEqual(await registry.call('core.quit', app, params), {
        result: { stopped: true },
      });
    }
    assert.deepEqual(asked, [
      { force: false, quit: true },
      { force: false, quit: true },
      { force: false, quit: true },
      { force: true, quit: true },
    ]);
  });

  test('quitting while jobs or downloads are under way stops nothing, counting them, unless forced', async () => {
    for (const [running, downloading] of [
      [2, 0],
      [0, 3],
      [1, 1],
    ]) {
      const { registry } = made(running, downloading);
      assert.deepEqual(await registry.call('core.quit', app, {}), {
        result: { stopped: false, jobs: running, downloads: downloading },
      });
      assert.deepEqual(await registry.call('core.quit', app, { force: true }), {
        result: { stopped: true },
      });
    }
  });

  test('let the launcher quit the core, with the same answers as the app', async () => {
    const idle = made();
    assert.deepEqual(await idle.registry.call('core.quit', launcher, {}), {
      result: { stopped: true },
    });
    assert.deepEqual(idle.asked, [{ force: false, quit: true }]);
    const busy = made(1, 2);
    assert.deepEqual(await busy.registry.call('core.quit', launcher, {}), {
      result: { stopped: false, jobs: 1, downloads: 2 },
    });
    assert.deepEqual(
      await busy.registry.call('core.quit', launcher, { force: true }),
      { result: { stopped: true } },
    );
    // With only its own scopes, which hold no core.control.
    assert.equal(launcher.scopes.has('core.control'), false);
  });

  test('quitting checks its caller again itself: only the app and the launcher, whatever scopes it was handed', async () => {
    const { deps, asked } = made();
    const quit = coreMethods(deps).find(
      (method) => method.name === 'core.quit',
    );
    assert.ok(quit);
    // Past the table's check, as a scope handed out by mistake would be.
    for (const caller of [
      context(grant, new Set(scopes)),
      context(grant, new Set(['launcher'] as Scope[])),
    ]) {
      for (const force of [false, true]) {
        await assert.rejects(
          async () => quit.run(caller, { force }),
          /^Error: Forbidden$/,
        );
      }
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(await quit.run(app, { force: false }), { stopped: true });
    assert.deepEqual(await quit.run(launcher, { force: false }), {
      stopped: true,
    });
  });

  test('refuse an AI app every one, even one handed every scope', async () => {
    const { registry, asked } = made();
    for (const caller of [context(grant), context(grant, new Set(scopes))]) {
      for (const name of registry.names()) {
        for (const params of [{}, { force: 'yes' }, { whenIdle: true }]) {
          const outcome = await registry.call(name, caller, params);
          assert.ok('error' in outcome, name);
          assert.equal(outcome.error.code, errorCodes.forbidden, name);
        }
      }
    }
    assert.deepEqual(asked, []);
  });

  test('refuse a launcher all but quitting, even one handed every scope', async () => {
    const { registry, asked } = made();
    const callers = [
      context({ kind: 'launcher' }),
      context({ kind: 'launcher' }, new Set(scopes)),
    ];
    for (const caller of callers) {
      for (const name of ['core.status', 'core.stop', 'core.restart']) {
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
      for (const name of ['core.stop', 'core.restart', 'core.quit']) {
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
      ['core.quit', { whenIdle: true }],
      ['core.quit', { restart: true }],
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
