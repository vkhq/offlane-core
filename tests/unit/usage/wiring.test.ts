// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { composeCore, CORE_TOPICS } from '../../../src/compose';
import type { CoreElectron, CoreFork } from '../../../src/electron/types';
import { bundledTools } from '../../../src/tools/registry';
import { USAGE_CONFIG_FILE } from '../../../src/usage/config';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { USAGE_TOPIC, type UsageState } from '../../../shared/usage/api';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'usage-wiring-')));
after(() => rmSync(root, { recursive: true, force: true }));

const context = (principal: Principal): CallContext => ({
  principal,
  scopes: scopesFor(principal, ['catalog.read', 'tools.run', 'jobs.own']),
  owner:
    principal.kind === 'app' ? localOwner(1) : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

let made = 0;

/** A whole core over a folder of its own, whose app's resources hold a
 *  file saying where to send. Requests are counted, and go nowhere. */
function composed(options: { packaged: boolean; env?: NodeJS.ProcessEnv }) {
  const home = path.join(root, String((made += 1)));
  const resources = path.join(home, 'Resources');
  mkdirSync(resources, { recursive: true });
  writeFileSync(
    path.join(resources, USAGE_CONFIG_FILE),
    JSON.stringify({
      v: 1,
      measurementId: 'G-TEST',
      apiSecret: 'test-secret',
      env: 'dev',
    }),
  );
  const unused = () => {
    throw new Error('Not part of this test.');
  };
  const electron: CoreElectron = {
    app: {
      version: () => '1.2.3',
      home,
      downloads: path.join(home, 'Downloads'),
      logs: path.join(home, 'logs'),
      appPath: home,
      resourcesPath: resources,
      locale: () => 'en-GB',
      preferredLanguages: () => ['en-GB'],
      systemVersion: () => '15.4.1',
      appForLink: unused,
      quit: () => {},
    },
    keychain: {
      available: async () => false,
      encrypt: unused,
      decrypt: unused,
    },
    fork: unused as unknown as CoreFork,
    shell: { trashItem: unused },
    notifier: {} as CoreElectron['notifier'],
    clipboard: {} as CoreElectron['clipboard'],
    images: {} as CoreElectron['images'],
    onWake: () => {},
  };
  const dataRoot = path.join(home, 'userData');
  const core = composeCore({
    dataRoot,
    isPackaged: options.packaged,
    target: 'darwin-arm64',
    electron,
    tools: bundledTools(),
    launcher: false,
    pageOpen: () => true,
    tempDir: home,
    feed: null,
    env: options.env ?? {},
  });
  const told: UsageState[] = [];
  core.hub.on((event) => {
    if (event.topic === USAGE_TOPIC) told.push(event.data as UsageState);
  });
  return { core, told, usageDir: path.join(dataRoot, 'usage') };
}

/** The network for the length of a test: every request noted, none made. */
function withoutNetwork() {
  const real = globalThis.fetch;
  const requests: { url: string; body: string }[] = [];
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    requests.push({ url: String(url), body: String(init?.body) });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return {
    requests,
    restore: () => {
      globalThis.fetch = real;
    },
  };
}

describe('usage sharing in the composed core', () => {
  test('its topic is one the core tells', () => {
    assert.ok((CORE_TOPICS as readonly string[]).includes(USAGE_TOPIC));
  });

  test('a core run from source never reads where to send, so sharing can’t be turned on', async () => {
    const network = withoutNetwork();
    const { core, told, usageDir } = composed({ packaged: false });
    try {
      const state = value<UsageState>(
        await core.registry.call('usage.set', app, { on: true }),
      );
      assert.deepEqual(state, {
        available: false,
        on: false,
        asked: false,
        queued: 0,
        lastSent: null,
      });
      value(
        await core.registry.call('usage.track', app, {
          name: 'window_shown',
          params: { via: 'dock' },
        }),
      );
      assert.equal(existsSync(usageDir), false);
      assert.deepEqual(told, []);
    } finally {
      await core.shutdown();
      network.restore();
    }
    assert.deepEqual(network.requests, []);
  });

  test('nor does a packaged one in the tests’ hidden mode', async () => {
    const network = withoutNetwork();
    const { core, usageDir } = composed({
      packaged: true,
      env: { OFFLANE_HIDDEN: '1' },
    });
    try {
      const state = value<UsageState>(
        await core.registry.call('usage.set', app, { on: true }),
      );
      assert.equal(state.available, false);
      assert.equal(state.on, false);
      assert.equal(existsSync(usageDir), false);
    } finally {
      await core.shutdown();
      network.restore();
    }
    assert.deepEqual(network.requests, []);
  });

  test('a packaged core shares once turned on, tells its topic, and Erase All leaves nothing', async () => {
    const network = withoutNetwork();
    const { core, told, usageDir } = composed({ packaged: true });
    try {
      const before = value<UsageState>(
        await core.registry.call('usage.state', app, {}),
      );
      assert.deepEqual([before.available, before.on], [true, false]);
      assert.equal(existsSync(usageDir), false);

      // An AI app is refused, whatever its grant lists.
      const refused = await core.registry.call(
        'usage.set',
        context({ kind: 'grant', grant: 'g1', name: 'An AI App' }),
        { on: true },
      );
      assert.ok('error' in refused);
      assert.equal(refused.error.code, errorCodes.forbidden);
      assert.equal(existsSync(usageDir), false);

      value(await core.registry.call('usage.set', app, { on: true }));
      assert.deepEqual(told.at(-1), {
        available: true,
        on: true,
        asked: true,
        queued: 1,
        lastSent: null,
      });
      assert.ok(readdirSync(usageDir).includes('install.json'));

      // The storage report lists the folder while it is there.
      const report = value<{ items: { id: string }[] }>(
        await core.registry.call('storage.report', app, {}),
      );
      assert.ok(report.items.some(({ id }) => id === 'usage'));

      await core.registry.call('storage.eraseAll', app, {});
      assert.equal(existsSync(usageDir), false);
      assert.deepEqual(told.at(-1), {
        available: true,
        on: false,
        asked: false,
        queued: 0,
        lastSent: null,
      });

      // Turned on again, what waits goes as the core stops.
      value(await core.registry.call('usage.set', app, { on: true }));
    } finally {
      await core.shutdown();
      network.restore();
    }
    assert.equal(network.requests.length, 1);
    const [request] = network.requests;
    assert.equal(
      request.url,
      'https://www.google-analytics.com/mp/collect?measurement_id=G-TEST&api_secret=test-secret',
    );
    const body = JSON.parse(request.body) as {
      events: { name: string; params: Record<string, unknown> }[];
      user_properties: Record<string, { value: string }>;
      user_location?: { country_id: string };
      device: Record<string, string>;
    };
    assert.deepEqual(
      body.events.map((event) => [event.name, event.params.debug_mode]),
      [['usage_on', 1]],
    );
    assert.deepEqual(Object.keys(body.user_properties).sort(), [
      'app_version',
      'arch',
      'core_version',
      'locale',
      'macos',
    ]);
    assert.deepEqual(body.user_properties.macos, { value: '15' });
    assert.deepEqual(body.user_location, { country_id: 'GB' });
    assert.equal(body.device.operating_system_version, '15.4.1');
    assert.doesNotMatch(request.body, /G-TEST|test-secret/);
  });

  test('the core’s own start is counted once sharing is on, and nothing once it stops', async () => {
    const network = withoutNetwork();
    const { core } = composed({ packaged: true });
    try {
      // Off: said and dropped.
      core.usage.coreStarted('app');
      value(await core.registry.call('usage.set', app, { on: true }));
      core.usage.coreStarted('login');
    } finally {
      await core.shutdown();
      core.usage.coreStarted('restart');
      await new Promise((resolve) => setTimeout(resolve, 50));
      network.restore();
    }
    assert.equal(network.requests.length, 1);
    const body = JSON.parse(network.requests[0].body) as {
      events: { name: string; params: Record<string, unknown> }[];
    };
    assert.deepEqual(
      body.events.map(({ name, params }) => [name, params.start, params.face]),
      [
        ['usage_on', undefined, 'core'],
        ['core_started', 'login', 'core'],
      ],
    );
  });
});
