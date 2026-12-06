// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { addUsageMethods } from '../../../src/methods/usage';
import { createUsageService } from '../../../src/usage';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import {
  mayHold,
  type Principal,
  scopesFor,
} from '../../../shared/core/principal';
import {
  grantableScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';
import { isTopic, topicRules } from '../../../shared/core/topics';
import { USAGE_TOPIC, type UsageState } from '../../../shared/usage/api';
import { PAGES } from '../../../shared/usage/catalogue';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'usage-methods-')));
after(() => rmSync(root, { recursive: true, force: true }));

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
// Each handed every scope by mistake: what it may never do is refused all
// the same.
const grant = context(
  { kind: 'grant', grant: 'g1', name: 'An AI App' },
  new Set(scopes),
);
const launcher = context({ kind: 'launcher' }, new Set(scopes));

const METHODS = [
  'usage.state',
  'usage.set',
  'usage.asked',
  'usage.track',
  'usage.focus',
  'usage.recent',
] as const;

/** Params each method takes when called as it should be. */
const GOOD: Record<(typeof METHODS)[number], unknown> = {
  'usage.state': undefined,
  'usage.set': { on: true },
  'usage.asked': {},
  'usage.track': { name: 'window_shown', params: { via: 'dock' } },
  'usage.focus': { focused: true },
  'usage.recent': undefined,
};

const [PAGE, TITLE] = [...PAGES][0];

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

let made = 0;

/** The methods over a real service whose network is counted, not there. */
function rig() {
  const dir = path.join(root, String((made += 1)), 'usage');
  let requests = 0;
  const told: UsageState[] = [];
  const usage = createUsageService({
    dir,
    config: async () => ({
      measurementId: 'G-TEST',
      apiSecret: 'test-secret',
      env: 'prod',
    }),
    fetch: async () => {
      requests += 1;
      return { ok: true, status: 204 };
    },
    now: () => 1_800_000_000_000,
    // Nothing falls due in a test: sending is the service's own tests'.
    timers: { set: () => null, clear: () => {} },
    about: () => ({}),
    onState: (state) => told.push(state),
  });
  const registry = new Registry({ hidden: [root] });
  addUsageMethods(registry, { usage });
  return { dir, registry, usage, told, requests: () => requests };
}

describe('who may hold the usage scope', () => {
  test('the app, and no grant and no launcher', () => {
    assert.equal(scopes.includes('usage'), true);
    assert.equal(grantableScopes.includes('usage'), false);
    assert.equal(mayHold({ kind: 'app' }, 'usage'), true);
    assert.equal(mayHold(grant.principal, 'usage'), false);
    assert.equal(mayHold(launcher.principal, 'usage'), false);
    assert.equal(scopesFor(grant.principal, ['usage']).has('usage'), false);
  });

  test('its topic is told only to those who hold it', () => {
    assert.equal(isTopic(USAGE_TOPIC), true);
    assert.deepEqual(topicRules[USAGE_TOPIC], {
      scope: 'usage',
      kind: 'state',
    });
  });
});

describe('usage as methods', () => {
  test('every method states the usage scope', () => {
    const { registry } = rig();
    assert.deepEqual(
      registry.names().filter((name) => name.startsWith('usage.')),
      [...METHODS].sort(),
    );
  });

  test('an AI app or the command line is refused each, whatever it sends', async () => {
    const { registry, dir, usage } = rig();
    for (const name of METHODS) {
      for (const params of [GOOD[name], { on: true }, 'anything', null]) {
        const error = errorOf(await registry.call(name, grant, params));
        assert.equal(error.code, errorCodes.forbidden, name);
        assert.equal(error.message, 'Forbidden', name);
      }
    }
    assert.equal((await usage.state()).on, false);
    assert.equal(existsSync(dir), false);
  });

  test('a launcher is refused each, and can’t turn sharing on or off', async () => {
    const { registry, dir, usage } = rig();
    for (const name of METHODS) {
      const error = errorOf(await registry.call(name, launcher, GOOD[name]));
      assert.equal(error.code, errorCodes.forbidden, name);
    }
    assert.equal((await usage.state()).on, false);
    assert.equal(existsSync(dir), false);

    // Nor off, once the person turned it on in the app.
    value(await registry.call('usage.set', app, { on: true }));
    errorOf(await registry.call('usage.set', launcher, { on: false }));
    assert.equal((await usage.state()).on, true);
  });

  test('a caller given the scope that isn’t the app may only ask the state', async () => {
    // As if a launcher were one day let hold the scope: the registry's
    // own check is passed here by calling the methods' work directly.
    const calls: string[] = [];
    const state: UsageState = {
      available: true,
      on: false,
      asked: false,
      queued: 0,
      lastSent: null,
    };
    const added: {
      name: string;
      params: (raw: unknown) => unknown;
      run: (ctx: CallContext, params: unknown) => unknown;
    }[] = [];
    addUsageMethods(
      {
        add: (method: (typeof added)[number]) => void added.push(method),
      } as unknown as Registry,
      {
        usage: {
          state: async () => state,
          set: async (on) => {
            calls.push(`set ${on}`);
            return state;
          },
          asked: async () => {
            calls.push('asked');
            return state;
          },
          report: async (_raw, by) => void calls.push(`report by ${by}`),
          focus: () => void calls.push('focus'),
          recent: async () => {
            calls.push('recent');
            return [];
          },
        },
      },
    );
    for (const method of added) {
      const run = async () =>
        method.run(launcher, method.params(GOOD[method.name as never]));
      if (method.name === 'usage.state') {
        assert.deepEqual(await run(), state);
      } else if (method.name === 'usage.track') {
        // Answered like any other, and given on as the launcher's, which
        // the service drops.
        assert.deepEqual(await run(), { ok: true });
      } else {
        await assert.rejects(run, /^Error: Forbidden$/, method.name);
      }
    }
    assert.deepEqual(calls, ['report by launcher']);
  });

  test('the app asks, answers, turns it on and off, and reads what was sent', async () => {
    const { registry, told } = rig();
    assert.deepEqual(value(await registry.call('usage.state', app, {})), {
      available: true,
      on: false,
      asked: false,
      queued: 0,
      lastSent: null,
    });
    const asked = value<UsageState>(
      await registry.call('usage.asked', app, undefined),
    );
    assert.deepEqual([asked.on, asked.asked], [false, true]);
    const on = value<UsageState>(
      await registry.call('usage.set', app, { on: true }),
    );
    assert.deepEqual([on.on, on.queued], [true, 1]);
    assert.equal(
      value(await registry.call('usage.focus', app, { focused: true })),
      undefined,
    );
    assert.deepEqual(value(await registry.call('usage.recent', app, {})), []);
    const off = value<UsageState>(
      await registry.call('usage.set', app, { on: false }),
    );
    assert.deepEqual([off.on, off.asked, off.queued], [false, true, 0]);
    // Each change was told, as the topic carries it.
    assert.deepEqual(
      told.map(({ on, asked, queued }) => [on, asked, queued]),
      [
        [false, true, 0],
        [true, true, 1],
        [false, true, 0],
      ],
    );
  });

  test('the app may report only the window’s events, and is answered the same', async () => {
    const { registry, usage } = rig();
    value(await registry.call('usage.set', app, { on: true }));
    const kept = [
      { name: 'window_shown', params: { via: 'dock' } },
      { name: 'page_view', params: { page_location: PAGE, page_title: TITLE } },
    ];
    const dropped: unknown[] = [
      // The core's own.
      { name: 'usage_on' },
      { name: 'launcher_shown', params: { via: 'hotkey' } },
      { name: 'core_started', params: { start: 'app' } },
      // Not in the catalogue, or not as it has them.
      { name: 'file_opened', params: { path: '/Users/someone/a.pdf' } },
      { name: 'page_view', params: { page_location: '/Users/someone' } },
      {
        name: 'window_shown',
        params: { via: 'dock' },
        path: '~/Desktop/notes.txt',
      },
      { name: 7 },
      {},
      // Not events.
      null,
      undefined,
      'window_shown',
      ['window_shown'],
      7,
    ];
    for (const raw of [...dropped, ...kept, ...dropped]) {
      assert.deepEqual(value(await registry.call('usage.track', app, raw)), {
        ok: true,
      });
    }
    // Turning it on is the one event before these.
    assert.equal((await usage.state()).queued, 1 + kept.length);
  });

  test('nothing is kept or sent while sharing is off', async () => {
    const { registry, dir, usage, requests } = rig();
    for (let i = 0; i < 30; i += 1) {
      assert.deepEqual(
        value(
          await registry.call('usage.track', app, {
            name: 'window_shown',
            params: { via: 'dock' },
          }),
        ),
        { ok: true },
      );
    }
    await usage.shutdown();
    assert.equal(requests(), 0);
    assert.equal(existsSync(dir), false);
  });

  test('params that aren’t as asked are refused, in words that hold none of them', async () => {
    const { registry, usage } = rig();
    const secret = '/Users/someone/Documents/tax-2026.pdf';
    const bad: [string, unknown][] = [
      ['usage.set', undefined],
      ['usage.set', {}],
      ['usage.set', { on: 'true' }],
      ['usage.set', { on: 1 }],
      ['usage.set', { on: true, also: secret }],
      ['usage.set', [true]],
      ['usage.focus', { focused: secret }],
      ['usage.focus', { focused: true, on: true }],
      ['usage.state', { on: true }],
      ['usage.asked', secret],
      ['usage.recent', [secret]],
    ];
    for (const [name, params] of bad) {
      const error = errorOf(await registry.call(name, app, params));
      assert.equal(error.code, errorCodes.badParams, name);
      assert.equal(error.message.includes('someone'), false, name);
    }
    assert.equal((await usage.state()).on, false);
  });
});
