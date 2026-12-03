// SPDX-License-Identifier: GPL-3.0-or-later
// What this Mac can do, as methods: anyone who reads the tool list sees it,
// a caller other than the app has it asked again at most once a minute, and
// only the app downloads a speech language.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../main/api/method';
import { Registry } from '../../../main/api/registry';
import {
  macMethods,
  mayRefresh,
  REFRESH_GAP_MS,
} from '../../../main/methods/mac';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantDefaultScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';
import type { MacState } from '../../../shared/helper/reasons';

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

const appPrincipal: Principal = { kind: 'app' };
const grantPrincipal: Principal = {
  kind: 'grant',
  grant: 'g1',
  name: 'An AI App',
};
const app = context(appPrincipal);
const grant = context(
  grantPrincipal,
  scopesFor(grantPrincipal, grantDefaultScopes),
);
const greedyGrant = context(grantPrincipal, new Set(scopes));
const launcher = context({ kind: 'launcher' }, new Set(scopes));

function made() {
  let now = 1_000_000;
  const asked: string[] = [];
  const registry = new Registry({ hidden: [] });
  for (const method of macMethods({
    capabilities: {
      current: (): MacState => ({ status: 'checking' }),
      recheck: () => void asked.push('recheck'),
    },
    tools: [],
    speechLanguages: {
      install: async (language) => {
        asked.push(`install ${language}`);
        return 'installed' as never;
      },
    },
    now: () => now,
  })) {
    registry.add(method);
  }
  return {
    registry,
    asked,
    later: (ms: number) => {
      now += ms;
    },
  };
}

describe('asking this Mac again', () => {
  test('the app always may; another caller once a minute', () => {
    assert.ok(mayRefresh(appPrincipal, 5, 6));
    assert.ok(mayRefresh(grantPrincipal, 0, 6));
    assert.ok(!mayRefresh(grantPrincipal, 100, 100 + REFRESH_GAP_MS - 1));
    assert.ok(mayRefresh(grantPrincipal, 100, 100 + REFRESH_GAP_MS));
    assert.ok(!mayRefresh({ kind: 'launcher' }, 100, 200));
  });

  test('a grant asking again within the minute is refused', async () => {
    const { registry, asked, later } = made();
    assert.ok('result' in (await registry.call('mac.refresh', grant, {})));
    const again = await registry.call('mac.refresh', grant, {});
    assert.ok('error' in again);
    assert.match(again.error.message, /a moment ago/);
    // The app's Try Again isn't held back by it.
    assert.ok('result' in (await registry.call('mac.refresh', app, {})));
    later(REFRESH_GAP_MS);
    assert.ok('result' in (await registry.call('mac.refresh', grant, {})));
    assert.deepEqual(asked, ['recheck', 'recheck', 'recheck']);
  });

  test('anyone who reads the tool list sees how this Mac stands', async () => {
    const { registry } = made();
    const outcome = await registry.call('mac.view', grant, undefined);
    assert.ok('result' in outcome);
  });
});

describe('downloading a speech language', () => {
  test('only the app may', async () => {
    const { registry, asked } = made();
    for (const ctx of [grant, greedyGrant, launcher]) {
      const outcome = await registry.call('mac.installSpeech', ctx, {
        language: 'fr-FR',
      });
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.forbidden);
    }
    assert.deepEqual(asked, []);
    const outcome = await registry.call('mac.installSpeech', app, {
      language: 'fr-FR',
    });
    assert.deepEqual(outcome, { result: undefined });
    assert.deepEqual(asked, ['install fr-FR']);
  });

  test('anything but a short code is refused before it is looked up', async () => {
    const { registry, asked } = made();
    for (const params of [{}, { language: 3 }, { language: 'x'.repeat(33) }]) {
      const outcome = await registry.call('mac.installSpeech', app, params);
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.badParams);
    }
    assert.deepEqual(asked, []);
  });
});
