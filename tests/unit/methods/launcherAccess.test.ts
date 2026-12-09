// SPDX-License-Identifier: GPL-3.0-or-later
// Pasting and reading the selection through the core: a launcher of its own
// asks the core to post keys, read what is selected and say whether Offlane
// is allowed Accessibility, so that only Offlane need be allowed it. Only
// Offlane's app and its launcher may; the keys are a closed set; nothing is
// posted while a password field has the keyboard; and without the native
// part each answers false or null rather than failing.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addLauncherMethods,
  type LauncherAccessDeps,
} from '../../../src/methods/launcher';
import type { LauncherNative } from '../../../src/native/launcher';
import { errorCodes } from '../../../shared/core/errors';
import {
  launcherKeys,
  launcherKeysMax,
} from '../../../shared/core/launcherApi';
import { ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantableScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';
import { fakeLauncherService } from './launcherFake';

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app'
      ? ownerKey('app1', 1)
      : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
const launcher = context({ kind: 'launcher' });
const grantPrincipal: Principal = {
  kind: 'grant',
  grant: 'g1',
  name: 'An AI App',
};

/** A native part that says what it was asked, as macOS would answer. */
function fakeNative(
  state: {
    trusted?: boolean;
    secure?: boolean;
    /** The secure input check that first finds a password field, counting
     *  from one; before it each finds none. */
    secureFrom?: number;
    /** The key posted that macOS refuses, counting from one. */
    failAt?: number;
    selected?: string | null;
    /** What a prompt leaves: allowed or not. */
    grantedOnAsk?: boolean;
    throws?: boolean;
  } = {},
) {
  const asked: string[] = [];
  let trusted = state.trusted ?? true;
  let checks = 0;
  let posts = 0;
  const fail = () => {
    if (state.throws) throw new Error('native part failed');
  };
  const native = {
    secureInput: () => {
      fail();
      asked.push('secureInput');
      checks++;
      if (state.secureFrom !== undefined) return checks >= state.secureFrom;
      return state.secure ?? false;
    },
    postKeys: (keys: string) => {
      fail();
      asked.push(`postKeys ${keys}`);
      posts++;
      if (posts === state.failAt) return false;
      // As the native part does, it posts nothing unless allowed.
      return trusted;
    },
    selectedText: (pid: number) => {
      fail();
      asked.push(`selectedText ${pid}`);
      return trusted ? (state.selected ?? 'chosen words') : null;
    },
    probeStatus: (permission: string) => {
      fail();
      asked.push(`probeStatus ${permission}`);
      return trusted ? 'granted' : 'denied';
    },
    probeAsk: (permission: string, done: (answer: unknown) => void) => {
      fail();
      asked.push(`probeAsk ${permission}`);
      if (state.grantedOnAsk) trusted = true;
      // Answered later, as macOS's answer comes on its own queue.
      setImmediate(() => done(trusted ? 'granted' : 'denied'));
      return true;
    },
  } as unknown as LauncherNative;
  return { native, asked };
}

function made(
  native: LauncherNative | null,
  extra: Partial<LauncherAccessDeps> = {},
) {
  const fake = fakeLauncherService();
  const registry = new Registry({ hidden: ['/Users/someone'] });
  const opened: string[] = [];
  addLauncherMethods(registry, {
    service: fake.service,
    screens: fake.screens,
    access: {
      native: () => native,
      openUrl: async (url) => {
        opened.push(url);
      },
      ...extra,
    },
  });
  return { registry, opened, calls: fake.calls };
}

const result = (outcome: unknown) => {
  assert.ok(
    typeof outcome === 'object' && outcome !== null && 'result' in outcome,
    JSON.stringify(outcome),
  );
  return outcome.result;
};

describe('pasting and the selection through the core', () => {
  for (const [who, ctx] of [
    ['the app', app],
    ['a launcher of its own', launcher],
  ] as const) {
    describe(`for ${who}`, () => {
      test('every key of the set is posted', async () => {
        const { native, asked } = fakeNative();
        const { registry } = made(native);
        for (const keys of launcherKeys) {
          const outcome = await registry.call('launcher.postKeys', ctx, {
            keys,
          });
          assert.deepEqual(result(outcome), { posted: true }, keys);
        }
        assert.deepEqual(
          asked.filter((one) => one.startsWith('postKeys')),
          launcherKeys.map((keys) => `postKeys ${keys}`),
        );
      });

      test('what is selected is read from the app named', async () => {
        const { native, asked } = fakeNative({ selected: 'a line' });
        const { registry } = made(native);
        const outcome = await registry.call('launcher.selectedText', ctx, {
          pid: 501,
        });
        assert.deepEqual(result(outcome), { text: 'a line' });
        assert.deepEqual(asked, ['selectedText 501']);
      });

      test('whether Offlane is allowed is said without asking', async () => {
        const { native, asked } = fakeNative();
        const { registry, opened } = made(native);
        for (const params of [undefined, {}, { ask: false }, { ask: true }]) {
          const outcome = await registry.call(
            'launcher.accessibility',
            ctx,
            params,
          );
          assert.deepEqual(result(outcome), { trusted: true });
        }
        assert.ok(asked.every((one) => one === 'probeStatus accessibility'));
        assert.deepEqual(opened, []);
      });
    });
  }

  describe('refused to a grant, and to anyone without the launcher scope', () => {
    const callers: [string, CallContext][] = [
      [
        'a grant with what grants may hold',
        context(grantPrincipal, new Set(grantableScopes)),
      ],
      ['a grant handed every scope', context(grantPrincipal, new Set(scopes))],
      [
        'the command line tool handed every scope',
        context(
          { kind: 'grant', grant: 'cli', name: 'Command Line' },
          new Set(scopes),
        ),
      ],
      [
        'a launcher without it',
        context({ kind: 'launcher' }, new Set(['catalog.read'])),
      ],
    ];
    for (const [who, ctx] of callers) {
      test(who, async () => {
        const { native, asked } = fakeNative();
        const { registry, opened } = made(native);
        for (const [name, params] of [
          ['launcher.postKeys', { keys: 'cmd+v' }],
          ['launcher.selectedText', { pid: 501 }],
          ['launcher.accessibility', { ask: true }],
        ] as const) {
          const outcome = await registry.call(name, ctx, params);
          assert.ok('error' in outcome, name);
          assert.equal(outcome.error.code, errorCodes.forbidden, name);
        }
        assert.deepEqual(asked, []);
        assert.deepEqual(opened, []);
      });
    }
  });

  test('a key outside the set is refused before the native part is asked', async () => {
    const { native, asked } = fakeNative();
    const { registry } = made(native);
    for (const params of [
      { keys: 'cmd+q' },
      { keys: 'CMD+V' },
      { keys: 'cmd+v ' },
      { keys: 'cmd+shift+v' },
      { keys: 'a' },
      { keys: [] },
      { keys: ['cmd+v', 'cmd+q'] },
      { keys: ['cmd+v', 9] },
      { keys: [['cmd+v']] },
      { keys: { 0: 'cmd+v', length: 1 } },
      { keys: 9 },
      { keys: 'cmd+v', times: 2 },
      {},
      null,
      'cmd+v',
    ]) {
      const outcome = await registry.call('launcher.postKeys', app, params);
      assert.ok('error' in outcome, JSON.stringify(params));
      assert.equal(outcome.error.code, errorCodes.badParams);
    }
    assert.deepEqual(asked, []);
  });

  describe('a list of keys', () => {
    const typed: (typeof launcherKeys)[number][] = [
      'delete',
      'delete',
      'delete',
      'cmd+v',
      'left',
      'left',
    ];

    for (const [who, ctx] of [
      ['the app', app],
      ['a launcher of its own', launcher],
    ] as const) {
      test(`is posted in order for ${who}, and says how many`, async () => {
        const { native, asked } = fakeNative();
        const { registry } = made(native);
        const outcome = await registry.call('launcher.postKeys', ctx, {
          keys: typed,
        });
        assert.deepEqual(result(outcome), { posted: typed.length });
        assert.deepEqual(
          asked.filter((one) => one.startsWith('postKeys')),
          typed.map((keys) => `postKeys ${keys}`),
        );
      });
    }

    test('of one key answers a count too', async () => {
      const { native } = fakeNative();
      const { registry } = made(native);
      assert.deepEqual(
        result(
          await registry.call('launcher.postKeys', app, { keys: ['cmd+v'] }),
        ),
        { posted: 1 },
      );
    });

    test('may be as long as the cap, and no longer', async () => {
      const { native, asked } = fakeNative();
      const { registry } = made(native);
      const most = Array.from(
        { length: launcherKeysMax },
        (_, at) => launcherKeys[at % launcherKeys.length],
      );
      assert.deepEqual(
        result(await registry.call('launcher.postKeys', app, { keys: most })),
        { posted: launcherKeysMax },
      );
      asked.length = 0;
      const outcome = await registry.call('launcher.postKeys', app, {
        keys: [...most, 'delete'],
      });
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.badParams);
      assert.deepEqual(asked, []);
    });

    test('counts as one call against the allowance', async () => {
      let now = 0;
      const { native } = fakeNative();
      const { registry } = made(native, { now: () => now });
      const keys = Array.from({ length: 1000 }, () => 'delete' as const);
      // Far more keys than the burst allows one by one, in many calls.
      for (let call = 0; call < 100; call++) {
        assert.deepEqual(
          result(await registry.call('launcher.postKeys', launcher, { keys })),
          { posted: 1000 },
          `${call}`,
        );
      }
      // Still held to its cap on calls.
      let refused = false;
      for (let call = 0; call < 1_000 && !refused; call++) {
        const outcome = result(
          await registry.call('launcher.postKeys', launcher, { keys }),
        );
        refused = (outcome as { posted: number }).posted === 0;
      }
      assert.ok(refused);
    });

    test('stops when a password field takes the keyboard part way', async () => {
      const { native, asked } = fakeNative({ secureFrom: 4 });
      const { registry } = made(native);
      const outcome = await registry.call('launcher.postKeys', launcher, {
        keys: typed,
      });
      assert.deepEqual(result(outcome), { posted: 3 });
      assert.deepEqual(asked, [
        'secureInput',
        'postKeys delete',
        'secureInput',
        'postKeys delete',
        'secureInput',
        'postKeys delete',
        'secureInput',
      ]);
    });

    test('stops at the first key macOS refuses', async () => {
      const { native, asked } = fakeNative({ failAt: 2 });
      const { registry } = made(native);
      const outcome = await registry.call('launcher.postKeys', app, {
        keys: ['cmd+v', 'left', 'left'],
      });
      assert.deepEqual(result(outcome), { posted: 1 });
      assert.deepEqual(
        asked.filter((one) => one.startsWith('postKeys')),
        ['postKeys cmd+v', 'postKeys left'],
      );
    });

    test('posts nothing where one key alone wouldn’t be', async () => {
      for (const native of [
        null,
        fakeNative({ throws: true }).native,
        fakeNative({ trusted: false }).native,
        fakeNative({ secure: true }).native,
        {} as unknown as LauncherNative,
      ]) {
        const { registry } = made(native);
        assert.deepEqual(
          result(
            await registry.call('launcher.postKeys', launcher, {
              keys: typed,
            }),
          ),
          { posted: 0 },
        );
      }
    });

    test('is refused to a grant', async () => {
      const { native, asked } = fakeNative();
      const { registry } = made(native);
      const outcome = await registry.call(
        'launcher.postKeys',
        context(grantPrincipal, new Set(scopes)),
        { keys: typed },
      );
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.forbidden);
      assert.deepEqual(asked, []);
    });
  });

  test('nothing is posted while a password field has the keyboard', async () => {
    const { native, asked } = fakeNative({ secure: true });
    const { registry } = made(native);
    for (const ctx of [app, launcher]) {
      const outcome = await registry.call('launcher.postKeys', ctx, {
        keys: 'cmd+v',
      });
      assert.deepEqual(result(outcome), { posted: false });
    }
    assert.deepEqual(asked, ['secureInput', 'secureInput']);
  });

  test('a process id that macOS couldn’t have given is refused', async () => {
    const { native, asked } = fakeNative();
    const { registry } = made(native);
    for (const params of [
      { pid: 0 },
      { pid: -1 },
      { pid: 1.5 },
      { pid: 2 ** 31 },
      { pid: Number.NaN },
      { pid: '501' },
      { pid: null },
      { pid: 501, more: true },
      {},
      undefined,
    ]) {
      const outcome = await registry.call('launcher.selectedText', app, params);
      assert.ok('error' in outcome, JSON.stringify(params));
      assert.equal(outcome.error.code, errorCodes.badParams);
    }
    for (const params of [{ ask: 'yes' }, { ask: true, open: true }, 1]) {
      const outcome = await registry.call(
        'launcher.accessibility',
        app,
        params,
      );
      assert.ok('error' in outcome, JSON.stringify(params));
      assert.equal(outcome.error.code, errorCodes.badParams);
    }
    assert.deepEqual(asked, []);
  });

  test('without Accessibility nothing is posted or read', async () => {
    const { native } = fakeNative({ trusted: false });
    const { registry, opened } = made(native);
    assert.deepEqual(
      result(
        await registry.call('launcher.postKeys', launcher, { keys: 'cmd+v' }),
      ),
      { posted: false },
    );
    assert.deepEqual(
      result(
        await registry.call('launcher.selectedText', launcher, { pid: 501 }),
      ),
      { text: null },
    );
    assert.deepEqual(
      result(await registry.call('launcher.accessibility', launcher, {})),
      { trusted: false },
    );
    // Only asking opens anything.
    assert.deepEqual(opened, []);
  });

  test('asked, macOS asks the person, and Settings opens if still not allowed', async () => {
    const { native, asked } = fakeNative({ trusted: false });
    const { registry, opened } = made(native);
    const outcome = await registry.call('launcher.accessibility', launcher, {
      ask: true,
    });
    assert.deepEqual(result(outcome), { trusted: false });
    assert.ok(asked.includes('probeAsk accessibility'));
    assert.deepEqual(opened, [
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    ]);
  });

  test('allowed once asked, Settings stays shut', async () => {
    const { native } = fakeNative({ trusted: false, grantedOnAsk: true });
    const { registry, opened } = made(native);
    const outcome = await registry.call('launcher.accessibility', app, {
      ask: true,
    });
    assert.deepEqual(result(outcome), { trusted: true });
    assert.deepEqual(opened, []);
  });

  test('a prompt that never answers doesn’t hold the call', async () => {
    const native = {
      probeStatus: () => 'denied',
      probeAsk: () => true,
    } as unknown as LauncherNative;
    const { registry, opened } = made(native, { askMs: 10 });
    const outcome = await registry.call('launcher.accessibility', app, {
      ask: true,
    });
    assert.deepEqual(result(outcome), { trusted: false });
    assert.equal(opened.length, 1);
  });

  test('a Settings that fails to open still answers', async () => {
    const { native } = fakeNative({ trusted: false });
    const { registry } = made(native, {
      openUrl: () => Promise.reject(new Error('macOS couldn’t open it.')),
    });
    const outcome = await registry.call('launcher.accessibility', app, {
      ask: true,
    });
    assert.deepEqual(result(outcome), { trusted: false });
  });

  for (const [what, native] of [
    ['without the native part', null],
    ['with a native part that throws', fakeNative({ throws: true }).native],
    // One built before these calls were bound answers nothing of them.
    ['with an older native part', {} as unknown as LauncherNative],
  ] as const) {
    test(`${what}, each answers false or null`, async () => {
      const { registry, opened } = made(native);
      for (const ctx of [app, launcher]) {
        assert.deepEqual(
          result(
            await registry.call('launcher.postKeys', ctx, { keys: 'cmd+v' }),
          ),
          { posted: false },
        );
        assert.deepEqual(
          result(
            await registry.call('launcher.selectedText', ctx, { pid: 501 }),
          ),
          { text: null },
        );
        assert.deepEqual(
          result(await registry.call('launcher.accessibility', ctx, {})),
          { trusted: false },
        );
      }
      // Without a native part there is no one to ask; Settings opens.
      const asked = await registry.call('launcher.accessibility', app, {
        ask: true,
      });
      assert.deepEqual(result(asked), { trusted: false });
      assert.ok(opened.length <= 1);
    });
  }

  test('without the methods’ deps, nothing is posted and no one is allowed', async () => {
    const fake = fakeLauncherService();
    const registry = new Registry({ hidden: ['/Users/someone'] });
    addLauncherMethods(registry, {
      service: fake.service,
      screens: fake.screens,
    });
    assert.deepEqual(
      result(await registry.call('launcher.postKeys', app, { keys: 'cmd+v' })),
      { posted: false },
    );
    assert.deepEqual(
      result(await registry.call('launcher.selectedText', app, { pid: 501 })),
      { text: null },
    );
    assert.deepEqual(
      result(await registry.call('launcher.accessibility', app, { ask: true })),
      { trusted: false },
    );
  });

  test('a caller that posts too fast is refused until its allowance refills', async () => {
    // The clock stands still, so nothing refills until it is moved on.
    let now = 0;
    const { native } = fakeNative();
    const { registry } = made(native, { now: () => now });
    const post = async (ctx: CallContext) =>
      result(await registry.call('launcher.postKeys', ctx, { keys: 'delete' }));
    let posted = 0;
    while (posted < 1_000) {
      const { posted: one } = (await post(launcher)) as { posted: boolean };
      if (!one) break;
      posted++;
    }
    // A long keyword taken back key by key fits; a flood doesn't.
    assert.ok(posted >= 100 && posted < 1_000, `${posted}`);
    // The selection counts against the same allowance.
    assert.deepEqual(
      result(
        await registry.call('launcher.selectedText', launcher, { pid: 501 }),
      ),
      { text: null },
    );
    // The app's allowance is its own.
    assert.deepEqual(await post(app), { posted: true });
    // A second later the launcher may post again.
    now += 1_000;
    assert.deepEqual(await post(launcher), { posted: true });
  });

  test('a selection too long to send is not sent', async () => {
    const { native } = fakeNative({ selected: 'x'.repeat(200_001) });
    const { registry } = made(native);
    assert.deepEqual(
      result(await registry.call('launcher.selectedText', app, { pid: 501 })),
      { text: null },
    );
  });
});
