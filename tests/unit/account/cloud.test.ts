// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  accountsSwitch,
  CLOUD_PROJECTS,
  cloudConfig,
  cloudName,
} from '../../../src/account/cloud';
import { hostingOrigin } from '../../../src/account/pending';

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
      assert.equal(project.hostingBase, `https://${project.projectId}.web.app`);
      assert.match(project.apiKey, /^AIza[0-9A-Za-z_-]{35}$/);
    }
    assert.equal(prod.name, 'prod');
    assert.equal(staging.name, 'staging');
    assert.notEqual(prod.projectId, staging.projectId);
    assert.notEqual(prod.apiKey, staging.apiKey);
  });
});

describe('the switch for sign-in', () => {
  test('off unless the run asks with exactly 1', () => {
    assert.equal(accountsSwitch({}), 'off');
    for (const odd of ['', '0', 'true', 'on', 'yes', '1 ', '11']) {
      assert.equal(accountsSwitch({ OFFLANE_ACCOUNTS: odd }), 'off', odd);
    }
    assert.equal(accountsSwitch({ OFFLANE_ACCOUNTS: '1' }), 'on');
  });

  test('off in a packaged app and in a run from source alike', () => {
    assert.equal(cloudConfig(true, {}).accounts, 'off');
    assert.equal(cloudConfig(false, {}).accounts, 'off');
    // Choosing a project doesn't turn it on.
    assert.equal(cloudConfig(true, { OFFLANE_CLOUD: 'prod' }).accounts, 'off');
  });

  test('the whole config for a run', () => {
    assert.deepEqual(cloudConfig(false, { OFFLANE_ACCOUNTS: '1' }), {
      ...CLOUD_PROJECTS.staging,
      accounts: 'on',
    });
    assert.deepEqual(cloudConfig(true, {}), {
      ...CLOUD_PROJECTS.prod,
      accounts: 'off',
    });
  });
});
