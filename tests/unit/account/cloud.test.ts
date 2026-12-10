// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  accountsSwitch,
  CLOUD_PROJECTS,
  cloudConfig,
  cloudName,
} from '../../../src/account/cloud';
import {
  type FirebaseRestConfig,
  IDENTITY_BASE,
  type RestFetch,
} from '../../../src/account/firebaseRest';
import {
  createPendingSignIn,
  hostingOrigin,
} from '../../../src/account/pending';

describe('which project a run talks to', () => {
  test('a packaged app the real one, anything else staging', () => {
    assert.equal(cloudName(true, {}), 'prod');
    assert.equal(cloudName(false, {}), 'staging');
  });

  test('the environment picks one by name, in either build', () => {
    assert.equal(cloudName(true, { OFFLANE_CLOUD: 'staging' }), 'staging');
    assert.equal(cloudName(false, { OFFLANE_CLOUD: 'prod' }), 'prod');
  });

  test('a name that is neither is not a choice', () => {
    for (const odd of ['', 'PROD', 'production', ' prod', 'https://x.test']) {
      assert.equal(cloudName(true, { OFFLANE_CLOUD: odd }), 'prod', odd);
      assert.equal(cloudName(false, { OFFLANE_CLOUD: odd }), 'staging', odd);
    }
  });

  test('each project is whole, and the two share nothing', () => {
    const { prod, staging } = CLOUD_PROJECTS;
    for (const project of [prod, staging]) {
      // The address the sign-in accepts: https, and nothing but a host.
      assert.equal(hostingOrigin(project.hostingBase), project.hostingBase);
      assert.match(project.apiKey, /^AIza[0-9A-Za-z_-]{35}$/);
    }
    assert.equal(prod.name, 'prod');
    assert.equal(staging.name, 'staging');
    assert.notEqual(prod.projectId, staging.projectId);
    assert.notEqual(prod.apiKey, staging.apiKey);
  });
});

describe('where the website is', () => {
  const BASES = {
    prod: 'https://www.offlane.app',
    staging: 'https://staging.offlane.app',
  } as const;

  test('each project names its own website', () => {
    assert.equal(CLOUD_PROJECTS.prod.hostingBase, BASES.prod);
    assert.equal(CLOUD_PROJECTS.staging.hostingBase, BASES.staging);
  });

  for (const name of ['prod', 'staging'] as const) {
    test(`on ${name}, sign-in starts on the website and trades its code there`, async () => {
      const base = BASES[name];
      const project = CLOUD_PROJECTS[name];
      const asked: string[] = [];
      // A fake network: the trade is refused, so nothing goes further.
      const fetch: RestFetch = async (url) => {
        asked.push(url);
        return { ok: false, status: 400, text: async () => '{}' };
      };
      const rest: FirebaseRestConfig = {
        fetch,
        apiKey: project.apiKey,
        projectId: project.projectId,
        identityBase: IDENTITY_BASE,
        tokenBase: 'https://token.invalid/v1',
        firestoreBase: 'https://firestore.invalid/v1',
      };
      const pending = createPendingSignIn({
        rest,
        hostingBase: project.hostingBase,
        setTimer: () => () => {},
      });
      const { url } = pending.begin();
      const parsed = new URL(url);
      assert.ok(url.startsWith(`${base}/sign-in?`), url);
      assert.equal(parsed.origin, base);
      assert.equal(parsed.pathname, '/sign-in');
      const state = parsed.searchParams.get('state') ?? '';
      await assert.rejects(
        pending.finish({ code: 'a-code-of-enough-length', state }),
      );
      assert.deepEqual(asked, [`${base}/api/exchangeDesktopCode`]);
    });
  }

  test('no address under src names the old hosted site', () => {
    const src = path.resolve(__dirname, '..', '..', '..', 'src');
    const found: string[] = [];
    for (const entry of readdirSync(src, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      if (/web\.app\b/.test(readFileSync(file, 'latin1')))
        found.push(path.relative(src, file));
    }
    assert.deepEqual(found, []);
  });
});

describe('the switch for sign-in', () => {
  test('on unless the run turns it off with exactly 0', () => {
    assert.equal(accountsSwitch({}), 'on');
    assert.equal(accountsSwitch({ OFFLANE_ACCOUNTS: '1' }), 'on');
    for (const odd of ['', 'false', 'no', 'off', ' 0', '0 ', '00']) {
      assert.equal(accountsSwitch({ OFFLANE_ACCOUNTS: odd }), 'on', odd);
    }
    assert.equal(accountsSwitch({ OFFLANE_ACCOUNTS: '0' }), 'off');
  });

  test('on in a packaged app and in a run from source alike', () => {
    assert.equal(cloudConfig(true, {}).accounts, 'on');
    assert.equal(cloudConfig(false, {}).accounts, 'on');
    // Choosing a project doesn't turn it off.
    assert.equal(cloudConfig(true, { OFFLANE_CLOUD: 'prod' }).accounts, 'on');
    assert.equal(cloudConfig(true, { OFFLANE_ACCOUNTS: '0' }).accounts, 'off');
    assert.equal(cloudConfig(false, { OFFLANE_ACCOUNTS: '0' }).accounts, 'off');
  });

  test('the whole config for a run', () => {
    assert.deepEqual(cloudConfig(false, {}), {
      ...CLOUD_PROJECTS.staging,
      accounts: 'on',
    });
    assert.deepEqual(cloudConfig(true, { OFFLANE_ACCOUNTS: '0' }), {
      ...CLOUD_PROJECTS.prod,
      accounts: 'off',
    });
  });
});
