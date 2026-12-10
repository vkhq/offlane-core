// SPDX-License-Identifier: GPL-3.0-or-later
// The account in a whole core, with the network counted and never reached.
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

import { ACCOUNT_TOPIC, type AccountState } from '../../../shared/account/api';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { scopes } from '../../../shared/core/scopes';
import { ACCOUNT_DIR } from '../../../src/account';
import { CLOUD_PROJECTS } from '../../../src/account/cloud';
import { SESSION_FILE, STATE_FILE } from '../../../src/account/session';
import { SYNC_FILE } from '../../../src/account/sync';
import type { CallContext } from '../../../src/api/method';
import { composeCore, CORE_TOPICS } from '../../../src/compose';
import type { CoreElectron, CoreFork } from '../../../src/electron/types';
import { bundledTools } from '../../../src/tools/registry';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'account-wiring-')));
after(() => rmSync(root, { recursive: true, force: true }));

const context = (principal: Principal): CallContext => ({
  principal,
  scopes: scopesFor(principal, [...scopes]),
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

const OTHERS = [
  'account.signIn',
  'account.finishSignIn',
  'account.cancelSignIn',
  'account.signOut',
  'account.refresh',
  'account.manageUrl',
];

const paramsFor = (name: string) =>
  name === 'account.finishSignIn'
    ? { code: 'a-code-of-enough-length', state: 'a-state-of-enough-length' }
    : {};

let made = 0;

/** A whole core over a folder of its own. */
function composed(options: { packaged: boolean; env?: NodeJS.ProcessEnv }) {
  const home = path.join(root, String((made += 1)));
  mkdirSync(home, { recursive: true });
  const unused = () => {
    throw new Error('Not part of this test.');
  };
  const wakes: (() => void)[] = [];
  const electron: CoreElectron = {
    app: {
      version: () => '1.2.3',
      home,
      downloads: path.join(home, 'Downloads'),
      logs: path.join(home, 'logs'),
      appPath: home,
      resourcesPath: path.join(home, 'Resources'),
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
    onWake: (fn) => void wakes.push(fn),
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
  const told: AccountState[] = [];
  core.hub.on((event) => {
    if (event.topic === ACCOUNT_TOPIC) told.push(event.data as AccountState);
  });
  return {
    core,
    told,
    wake: () => wakes.forEach((fn) => fn()),
    accountDir: path.join(dataRoot, ACCOUNT_DIR),
  };
}

/** The network for the length of a test: every request noted, none made. */
function withoutNetwork() {
  const real = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    requests.push(String(url));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return {
    requests,
    restore: () => {
      globalThis.fetch = real;
    },
  };
}

/** Lets what a start set going come to rest. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('the account in the composed core', () => {
  test('its topic is one the core tells', () => {
    assert.ok((CORE_TOPICS as readonly string[]).includes(ACCOUNT_TOPIC));
  });

  for (const packaged of [true, false]) {
    test(`turned off for a run, sign-in is off in a ${packaged ? 'packaged' : 'source'} core: unavailable, the rest refused, nothing asked or kept`, async () => {
      const network = withoutNetwork();
      const { core, told, wake, accountDir } = composed({
        packaged,
        env: { OFFLANE_ACCOUNTS: '0' },
      });
      try {
        core.start();
        await settle();
        assert.deepEqual(
          value(await core.registry.call('account.get', app, {})),
          {
            kind: 'unavailable',
          },
        );
        for (const name of OTHERS) {
          const outcome = await core.registry.call(name, app, paramsFor(name));
          assert.ok('error' in outcome, name);
        }
        wake();
        await settle();
        assert.deepEqual(told, [{ kind: 'unavailable' }]);
        assert.equal(existsSync(accountDir), false);
      } finally {
        await core.shutdown();
        network.restore();
      }
      assert.deepEqual(
        network.requests.filter((url) => /offlane|googleapis/.test(url)),
        [],
      );
    });
  }

  test('on by default, a source core signs in on staging and a packaged one on the real project', async () => {
    const network = withoutNetwork();
    try {
      for (const [packaged, project, env] of [
        [false, CLOUD_PROJECTS.staging, {}],
        [true, CLOUD_PROJECTS.prod, {}],
        // Asking for it by name, as runs did before it was on, changes nothing.
        [false, CLOUD_PROJECTS.staging, { OFFLANE_ACCOUNTS: '1' }],
      ] as const) {
        const { core, told, accountDir } = composed({ packaged, env });
        try {
          assert.deepEqual(
            value(await core.registry.call('account.get', app, {})),
            { kind: 'signedOut' },
          );
          const { url } = value<{ url: string }>(
            await core.registry.call('account.signIn', app, {}),
          );
          assert.ok(url.startsWith(`${project.hostingBase}/sign-in?`));
          assert.equal(told.at(-1)?.kind, 'signingIn');
          // The account page sits beside the sign-in page, on the same site.
          assert.deepEqual(
            value(await core.registry.call('account.manageUrl', app, {})),
            { url: `${project.hostingBase}/account` },
          );
          // An AI app is refused, whatever its grant lists.
          const refused = await core.registry.call(
            'account.get',
            context({ kind: 'grant', grant: 'g1', name: 'An AI App' }),
            {},
          );
          assert.ok('error' in refused);
          // A waiting sign-in keeps nothing on disk.
          assert.equal(existsSync(accountDir), false);
        } finally {
          await core.shutdown();
        }
      }
    } finally {
      network.restore();
    }
    assert.deepEqual(
      network.requests.filter((url) => /offlane|googleapis/.test(url)),
      [],
    );
  });

  test('Erase All leaves nothing of a kept session, with sign-in on or off', async () => {
    const network = withoutNetwork();
    try {
      for (const env of [{}, { OFFLANE_ACCOUNTS: '0' }]) {
        const { core, accountDir } = composed({ packaged: false, env });
        try {
          mkdirSync(accountDir, { recursive: true });
          writeFileSync(path.join(accountDir, SESSION_FILE), 'sealed');
          writeFileSync(path.join(accountDir, STATE_FILE), '{}');
          writeFileSync(path.join(accountDir, SYNC_FILE), '{}');
          await core.registry.call('storage.eraseAll', app, {});
          assert.equal(existsSync(accountDir), false);
        } finally {
          await core.shutdown();
        }
      }
    } finally {
      network.restore();
    }
  });
});
