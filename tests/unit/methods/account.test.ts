// SPDX-License-Identifier: GPL-3.0-or-later
// The account's methods over the real service, a fake sign-in service, a
// fake sealer and timers that never fire: nothing here touches the network.
// The tokens are made-up strings, odd enough that finding one in a state,
// an answer or an error can't be chance.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  type ApiSchema,
  apiSchema,
  type Schema,
  validate,
} from '../../../scripts/api-schema';
import { ACCOUNT_TOPIC, type AccountState } from '../../../shared/account/api';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import {
  clientRule,
  mayHold,
  type Principal,
  scopesFor,
} from '../../../shared/core/principal';
import { grantableScopes, scopes } from '../../../shared/core/scopes';
import { isTopic, topicRules } from '../../../shared/core/topics';
import { createAccountService } from '../../../src/account';
import {
  CLOUD_PROJECTS,
  type CloudConfig,
  type CloudEnv,
  cloudConfig,
} from '../../../src/account/cloud';
import type { RestFetch } from '../../../src/account/firebaseRest';
import type { SessionSealer } from '../../../src/account/session';
import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { addAccountMethods, checkFinish } from '../../../src/methods/account';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'account-methods-')));
after(() => rmSync(root, { recursive: true, force: true }));

const ID = 'id-token-Kp3.made-up.for-tests';
const REFRESH = 'refresh-token-Vw5.made-up.for-tests';
const CUSTOM = 'custom-token-Zr8.made-up.for-tests';
const CODE = 'handback-code-Jq4_made-up';
const TOKENS = [ID, REFRESH, CUSTOM, CODE];
const UID = 'uid-one';
const START = 1_800_000_000_000;
const HOSTING = CLOUD_PROJECTS.staging.hostingBase;

/** Every method of the account, as the contract lists them. */
const METHODS = [
  'account.cancelSignIn',
  'account.finishSignIn',
  'account.get',
  'account.manageUrl',
  'account.refresh',
  'account.signIn',
  'account.signOut',
] as const;

/** Params each method takes when called as it should be. */
const GOOD: Record<(typeof METHODS)[number], unknown> = {
  'account.cancelSignIn': {},
  'account.finishSignIn': { code: CODE, state: 'a-state-of-enough-length' },
  'account.get': undefined,
  'account.manageUrl': {},
  'account.refresh': {},
  'account.signIn': {},
  'account.signOut': {},
};

const context = (
  principal: Principal,
  granted: unknown[] = [],
): CallContext => ({
  principal,
  scopes: scopesFor(principal, granted),
  owner:
    principal.kind === 'app' ? localOwner(1) : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
/** A grant is what an AI app and the command line both connect as. */
const mcp: Principal = { kind: 'grant', grant: 'g1', name: 'An AI App' };
const cli: Principal = { kind: 'grant', grant: 'g2', name: 'Command Line' };
const launcher: Principal = { kind: 'launcher' };

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

/** A sealer that hides its text, so a token found in a file was not sealed. */
const sealer: SessionSealer = {
  available: async () => true,
  encrypt: async (text) => Buffer.from(Buffer.from(text).toString('hex')),
  decrypt: async (data) => Buffer.from(data.toString(), 'hex').toString(),
};

let made = 0;

/** The methods over a real service. Requests are noted and answered by a
 *  fake of the sign-in service; no timer ever fires. */
function rig(
  options: {
    /** The run's switches; sign-in is on unless they turn it off. */
    env?: CloudEnv;
    /** Awaited before the person is looked up, as the session is kept. */
    lookup?: () => Promise<void>;
    /** Awaited before the code is traded. */
    exchange?: () => Promise<void>;
  } = {},
) {
  const dir = path.join(root, String((made += 1)), 'account');
  const requests: {
    url: string;
    headers: Record<string, string>;
    body: string;
  }[] = [];
  let timers = 0;
  const answer = (body: unknown, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  });
  const fetch: RestFetch = async (url, init) => {
    requests.push({ url, headers: init.headers, body: init.body ?? '' });
    if (url === `${HOSTING}/api/exchangeDesktopCode`) {
      await options.exchange?.();
      const sent = JSON.parse(init.body ?? '{}') as { code?: string };
      return sent.code === CODE
        ? answer({ customToken: CUSTOM })
        : answer({ error: {} }, 400);
    }
    if (url.includes('accounts:signInWithCustomToken'))
      return answer({ idToken: ID, refreshToken: REFRESH, expiresIn: '3600' });
    if (url.includes('accounts:lookup')) {
      await options.lookup?.();
      return answer({
        users: [
          {
            localId: UID,
            email: 'person@example.com',
            displayName: 'A Person',
            emailVerified: true,
          },
        ],
      });
    }
    if (url.includes('/token'))
      return answer({
        id_token: ID,
        refresh_token: REFRESH,
        expires_in: '3600',
        user_id: UID,
      });
    throw new Error('Not part of this test.');
  };
  const told: AccountState[] = [];
  const config: CloudConfig = cloudConfig(false, options.env ?? {});
  const account = createAccountService({
    config,
    dir,
    sealer,
    fetch,
    onState: (state) => told.push(state),
    now: () => START,
    timers: {
      set: () => (timers += 1),
      clear: () => {},
    },
  });
  const registry = new Registry({ hidden: [root] });
  addAccountMethods(registry, { account });
  const call = (name: string, params?: unknown, ctx = app) =>
    registry.call(name, ctx, params);
  /** Starts a sign-in and gives the state its address carries. */
  const begin = async () => {
    const { url } = value<{ url: string }>(await call('account.signIn'));
    return { url, state: new URL(url).searchParams.get('state') ?? '' };
  };
  /** Signs the fake person in, all the way. */
  const signIn = async () => {
    const { state } = await begin();
    value(await call('account.finishSignIn', { code: CODE, state }));
  };
  return {
    dir,
    account,
    registry,
    call,
    begin,
    signIn,
    told,
    requests,
    timers: () => timers,
  };
}

/** Whether any of the made-up tokens is anywhere in `thing`. */
const holdsToken = (thing: unknown): boolean => {
  const text = JSON.stringify(thing) ?? '';
  return TOKENS.some((token) => text.includes(token));
};

describe('who may hold the account scope', () => {
  test('the app, and no grant and no launcher', () => {
    assert.equal(scopes.includes('account'), true);
    assert.equal(grantableScopes.includes('account'), false);
    assert.equal(mayHold({ kind: 'app' }, 'account'), true);
    for (const principal of [mcp, cli, launcher]) {
      assert.equal(mayHold(principal, 'account'), false);
      assert.equal(scopesFor(principal, ['account']).has('account'), false);
    }
    // Both an AI app and the command line connect as a grant.
    assert.equal(clientRule('mcp')?.principal, 'grant');
    assert.equal(clientRule('cli')?.principal, 'grant');
  });

  test('its topic is told only to those who hold it', () => {
    assert.equal(isTopic(ACCOUNT_TOPIC), true);
    assert.deepEqual(topicRules[ACCOUNT_TOPIC], {
      scope: 'account',
      kind: 'state',
    });
  });
});

describe('the account as methods', () => {
  test('there are exactly the seven, each stating the account scope', () => {
    const { registry } = rig();
    assert.deepEqual(
      registry.names().filter((name) => name.startsWith('account.')),
      [...METHODS],
    );
  });

  test('every method is refused to an AI app’s grant and the command line’s, whatever they list', async () => {
    for (const principal of [mcp, cli, launcher]) {
      const { call, told, requests, dir } = rig();
      const listed = context(principal, [...scopes]);
      // A context made with the scope by mistake is refused as well.
      const forged: CallContext = {
        ...listed,
        scopes: new Set(scopes),
      };
      for (const ctx of [listed, forged]) {
        for (const name of METHODS) {
          const error = errorOf(await call(name, GOOD[name], ctx));
          assert.equal(error.code, errorCodes.forbidden, name);
          assert.equal(error.message, 'Forbidden');
        }
      }
      assert.deepEqual(told, []);
      assert.deepEqual(requests, []);
      assert.equal(existsSync(dir), false);
    }
  });

  test('a caller that isn’t the app is refused even holding the scope', async () => {
    // No such caller can be made today: this is the methods' own check,
    // for a kind of caller one day given the scope.
    const { account } = rig();
    const registry = new Registry({ hidden: [root] });
    addAccountMethods(registry, { account });
    const odd = {
      ...app,
      principal: { kind: 'other' } as unknown as Principal,
    };
    for (const name of METHODS) {
      assert.ok('error' in (await registry.call(name, odd, GOOD[name])), name);
    }
  });

  test('methods that take nothing refuse anything else', async () => {
    const { call } = rig();
    for (const name of METHODS.filter((n) => n !== 'account.finishSignIn')) {
      const error = errorOf(await call(name, { extra: 1 }));
      assert.equal(error.code, errorCodes.badParams, name);
    }
  });

  test('a link’s parts are checked, and never quoted back', () => {
    assert.deepEqual(checkFinish({ code: 'c', state: 's' }), {
      code: 'c',
      state: 's',
    });
    for (const bad of [
      undefined,
      null,
      'text',
      [],
      {},
      { code: CODE },
      { code: CODE, state: 7 },
      { code: CODE, state: 's', more: 1 },
      { code: 'x'.repeat(1025), state: 's' },
    ]) {
      assert.throws(
        () => checkFinish(bad),
        (error: Error) => !holdsToken(error.message),
      );
    }
  });

  test('signed out at first, and asking makes no request', async () => {
    const { call, account, requests, dir } = rig();
    await account.start();
    assert.deepEqual(value(await call('account.get')), { kind: 'signedOut' });
    assert.deepEqual(value(await call('account.refresh')), {
      kind: 'signedOut',
    });
    assert.deepEqual(requests, []);
    assert.equal(existsSync(dir), false);
  });

  test('signing in gives the hosted page, and the state says so', async () => {
    const { call, begin, told } = rig();
    const { url } = await begin();
    const address = new URL(url);
    assert.equal(address.origin + address.pathname, `${HOSTING}/sign-in`);
    assert.deepEqual(
      [...address.searchParams.keys()],
      ['state', 'challenge', 'v'],
    );
    assert.equal(address.searchParams.get('v'), '2');
    const state = { kind: 'signingIn', since: START };
    assert.deepEqual(value(await call('account.get')), state);
    assert.deepEqual(told, [state]);
  });

  test('signing in twice cancels the first', async () => {
    const { call, begin, requests } = rig();
    const first = await begin();
    const second = await begin();
    assert.notEqual(first.state, second.state);
    // The first sign-in's link is refused, and the second still waits.
    const refused = errorOf(
      await call('account.finishSignIn', { code: CODE, state: first.state }),
    );
    assert.equal(holdsToken(refused), false);
    assert.equal(refused.message.includes(first.state), false);
    assert.deepEqual(requests, []);
    assert.equal(
      value<AccountState>(await call('account.get')).kind,
      'signingIn',
    );
    value(
      await call('account.finishSignIn', { code: CODE, state: second.state }),
    );
    assert.equal(
      value<AccountState>(await call('account.get')).kind,
      'signedIn',
    );
  });

  test('a finished sign-in signs the person in, and no answer or state holds a token', async () => {
    const { call, begin, told, dir, account } = rig();
    const { state } = await begin();
    const done = value(
      await call('account.finishSignIn', { code: CODE, state }),
    );
    assert.deepEqual(done, {});
    const signedIn = {
      kind: 'signedIn',
      user: {
        uid: UID,
        email: 'person@example.com',
        name: 'A Person',
        emailVerified: true,
      },
      plan: 'free',
      checkedAt: START,
      problem: null,
    };
    assert.deepEqual(value(await call('account.get')), signedIn);
    assert.deepEqual(told, [
      { kind: 'signingIn', since: START },
      { kind: 'signingIn', since: START, finishing: true },
      signedIn,
    ]);
    assert.equal(holdsToken(told), false);
    assert.equal(holdsToken(value(await call('account.refresh'))), false);
    await account.settled();
    assert.deepEqual(readdirSync(dir).sort(), [
      'session.bin',
      'state.json',
      'sync.json',
    ]);
    // The same link a second time is refused.
    assert.ok(
      'error' in (await call('account.finishSignIn', { code: CODE, state })),
    );
  });

  test('waiting in the browser is not finishing; keeping the session is', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { call, begin, told } = rig({ lookup: () => held });
    const { state } = await begin();
    const waiting = value<AccountState>(await call('account.get'));
    assert.deepEqual(waiting, { kind: 'signingIn', since: START });
    assert.equal('finishing' in waiting, false);
    const finished = call('account.finishSignIn', { code: CODE, state });
    // The link has come back, and the session is still being kept.
    while (told.length < 2) await new Promise((r) => setImmediate(r));
    const finishing = { kind: 'signingIn', since: START, finishing: true };
    assert.deepEqual(told, [waiting, finishing]);
    assert.deepEqual(value(await call('account.get')), finishing);
    release();
    value(await finished);
    assert.equal(told.length, 3);
    assert.equal(told.at(-1)?.kind, 'signedIn');
  });

  test('finishing is told as the link is taken, before its code is traded', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { call, begin, told, requests } = rig({ exchange: () => held });
    const { state } = await begin();
    const finished = call('account.finishSignIn', { code: CODE, state });
    const finishing = { kind: 'signingIn', since: START, finishing: true };
    while (requests.length < 1) await new Promise((r) => setImmediate(r));
    // The trade has been asked for and not answered.
    assert.equal(requests.length, 1);
    assert.deepEqual(told, [{ kind: 'signingIn', since: START }, finishing]);
    assert.deepEqual(value(await call('account.get')), finishing);
    release();
    value(await finished);
    assert.equal(told.length, 3);
    assert.equal(told.at(-1)?.kind, 'signedIn');
  });

  test('a link refused before it is taken tells no finishing', async () => {
    const { call, begin, told, requests } = rig();
    const { state } = await begin();
    for (const link of [
      { code: 'short', state },
      { code: CODE, state: 'a-state-someone-else-made-up' },
      { code: CODE, state: 42 },
    ])
      errorOf(await call('account.finishSignIn', link));
    assert.deepEqual(requests, []);
    assert.deepEqual(told, [{ kind: 'signingIn', since: START }]);
    assert.deepEqual(value(await call('account.get')), {
      kind: 'signingIn',
      since: START,
    });
  });

  test('a trade that fails while finishing ends signed out, and tells it', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { call, begin, told } = rig({ exchange: () => held });
    const { state } = await begin();
    const finished = call('account.finishSignIn', {
      code: 'a-code-nobody-was-given',
      state,
    });
    while (told.length < 2) await new Promise((r) => setImmediate(r));
    release();
    errorOf(await finished);
    assert.deepEqual(told, [
      { kind: 'signingIn', since: START },
      { kind: 'signingIn', since: START, finishing: true },
      { kind: 'signedOut' },
    ]);
    assert.deepEqual(value(await call('account.get')), { kind: 'signedOut' });
  });

  test('cancelled while the code is being traded: signed out, and nothing kept', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { call, begin, told, dir } = rig({ exchange: () => held });
    const { state } = await begin();
    const finished = call('account.finishSignIn', { code: CODE, state });
    while (told.length < 2) await new Promise((r) => setImmediate(r));
    assert.deepEqual(value(await call('account.cancelSignIn')), {});
    assert.deepEqual(told.at(-1), { kind: 'signedOut' });
    release();
    errorOf(await finished);
    assert.deepEqual(told, [
      { kind: 'signingIn', since: START },
      { kind: 'signingIn', since: START, finishing: true },
      { kind: 'signedOut' },
    ]);
    assert.deepEqual(value(await call('account.get')), { kind: 'signedOut' });
    assert.equal(existsSync(dir), false);
  });

  test('a session that can’t be kept ends finishing as it was before', async () => {
    const { call, begin, told } = rig({
      lookup: () => Promise.reject(new Error('No answer.')),
    });
    const { state } = await begin();
    errorOf(await call('account.finishSignIn', { code: CODE, state }));
    assert.deepEqual(told, [
      { kind: 'signingIn', since: START },
      { kind: 'signingIn', since: START, finishing: true },
      { kind: 'signedOut' },
    ]);
    assert.deepEqual(value(await call('account.get')), { kind: 'signedOut' });
  });

  test('a link for no waiting sign-in is refused, and changes nothing', async () => {
    const { call, begin, requests, told } = rig();
    const made = 'a-state-someone-else-made-up';
    const none = errorOf(
      await call('account.finishSignIn', { code: CODE, state: made }),
    );
    assert.equal(none.code, errorCodes.failed);
    await begin();
    const wrong = errorOf(
      await call('account.finishSignIn', { code: CODE, state: made }),
    );
    for (const error of [none, wrong]) {
      assert.equal(holdsToken(error), false);
      assert.equal(error.message.includes(made), false);
    }
    assert.deepEqual(requests, []);
    assert.deepEqual(told, [
      { kind: 'signedOut' },
      { kind: 'signingIn', since: START },
    ]);
  });

  test('a code the service refuses ends the sign-in, signed out', async () => {
    const { call, begin, dir } = rig();
    const { state } = await begin();
    const error = errorOf(
      await call('account.finishSignIn', {
        code: 'a-code-nobody-was-given',
        state,
      }),
    );
    assert.equal(error.message.includes('a-code-nobody'), false);
    assert.deepEqual(value(await call('account.get')), { kind: 'signedOut' });
    assert.equal(existsSync(dir), false);
  });

  test('cancelling forgets the waiting sign-in', async () => {
    const { call, begin, told } = rig();
    const { state } = await begin();
    assert.deepEqual(value(await call('account.cancelSignIn')), {});
    assert.deepEqual(told.at(-1), { kind: 'signedOut' });
    assert.ok(
      'error' in (await call('account.finishSignIn', { code: CODE, state })),
    );
    assert.deepEqual(value(await call('account.get')), { kind: 'signedOut' });
  });

  test('signing out leaves no file and tells it', async () => {
    const { call, signIn, told, dir } = rig();
    await signIn();
    assert.deepEqual(value(await call('account.signOut')), {});
    assert.deepEqual(told.at(-1), { kind: 'signedOut' });
    assert.equal(existsSync(dir), false);
    // And a sign-in that was waiting is forgotten with it.
    const { url } = value<{ url: string }>(await call('account.signIn'));
    value(await call('account.signOut'));
    assert.ok(
      'error' in
        (await call('account.finishSignIn', {
          code: CODE,
          state: new URL(url).searchParams.get('state'),
        })),
    );
  });

  test('Erase All’s part removes the folder too', async () => {
    const { account, signIn, dir, told } = rig();
    await signIn();
    await account.erase();
    assert.equal(existsSync(dir), false);
    assert.deepEqual(told.at(-1), { kind: 'signedOut' });
  });

  test('the manage page is the hosted one', async () => {
    const { call } = rig();
    assert.deepEqual(value(await call('account.manageUrl')), {
      url: `${HOSTING}/account`,
    });
  });

  test('deleting the account is not a method: it is answered as any unknown one', async () => {
    const { call, signIn, requests, dir } = rig();
    await signIn();
    const before = requests.length;
    assert.deepEqual(
      await call('account.delete', {}),
      await call('account.noSuchMethod', {}),
    );
    assert.equal(requests.length, before);
    assert.equal(
      value<AccountState>(await call('account.get')).kind,
      'signedIn',
    );
    assert.equal(existsSync(dir), true);
  });

  test('no source asks the service to delete an account', () => {
    const src = path.resolve(__dirname, '../../../src');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' });
    for (const name of files) {
      if (!/\.(ts|mm|swift)$/.test(name)) continue;
      const text = readFileSync(path.join(src, name), 'utf8');
      assert.doesNotMatch(text, /\/api\/deleteAccount/, name);
    }
  });
});

/** The switch a run that must make no account request turns sign-in off
 *  with. */
const OFF: CloudEnv = { OFFLANE_ACCOUNTS: '0' };

describe('with sign-in turned off', () => {
  test('the state is unavailable, and the topic says the same', async () => {
    const { call, account, told } = rig({ env: OFF });
    await account.start();
    assert.deepEqual(value(await call('account.get')), { kind: 'unavailable' });
    assert.deepEqual(told, [{ kind: 'unavailable' }]);
  });

  test('every other method is refused, and nothing is asked, kept or timed', async () => {
    const { call, account, told, requests, timers, dir } = rig({ env: OFF });
    await account.start();
    for (const name of METHODS.filter((n) => n !== 'account.get')) {
      const error = errorOf(await call(name, GOOD[name]));
      assert.equal(error.code, errorCodes.failed, name);
      assert.equal(error.message, 'Offlane accounts aren’t available yet.');
    }
    account.wake();
    account.stop();
    await account.erase();
    assert.deepEqual(requests, []);
    assert.equal(timers(), 0);
    assert.equal(existsSync(dir), false);
    assert.deepEqual(told, [{ kind: 'unavailable' }]);
  });

  test('Erase All still removes a session a run with it on had kept', async () => {
    const on = rig();
    await on.signIn();
    await on.account.settled();
    on.account.stop();
    const off = createAccountService({
      config: cloudConfig(false, OFF),
      dir: on.dir,
      sealer,
      fetch: async () => {
        throw new Error('No request is made while sign-in is off.');
      },
      onState: () => {},
    });
    assert.deepEqual(off.state(), { kind: 'unavailable' });
    assert.deepEqual(readdirSync(on.dir).sort(), [
      'session.bin',
      'state.json',
      'sync.json',
    ]);
    await off.erase();
    assert.equal(existsSync(on.dir), false);
  });
});

describe('the account in the API schema', () => {
  let schema: ApiSchema;
  before(() => {
    schema = apiSchema(path.resolve(__dirname, '../../..'));
  });

  test('every method is published, under the account scope', () => {
    assert.deepEqual(
      Object.keys(schema.methods).filter((name) => name.startsWith('account.')),
      [...METHODS],
    );
    for (const name of METHODS) {
      assert.equal(schema.methods[name].scope, 'account', name);
    }
    assert.deepEqual(schema.methods['account.finishSignIn'].params, {
      $ref: '#/$defs/AccountFinishParams',
    });
    const link = schema.$defs.AccountFinishParams;
    assert.deepEqual(Object.keys(link.properties ?? {}), ['code', 'state']);
    assert.deepEqual(link.required, ['code', 'state']);
    assert.equal(
      schema.connection.clients.app.scopes.includes('account'),
      true,
    );
    for (const kind of ['mcp', 'cli', 'launcher']) {
      assert.equal(
        schema.connection.clients[kind].scopes.includes('account'),
        false,
        kind,
      );
    }
  });

  /** Every property name a schema can carry, through the types it names. */
  const fieldsOf = (schema_: Schema, seen = new Set<string>()): Set<string> => {
    const names = new Set<string>();
    const walk = (part: Schema | boolean | undefined) => {
      if (!part || part === true) return;
      if (part.$ref) {
        const name = part.$ref.replace(/^#\/\$defs\//, '');
        if (seen.has(name)) return;
        seen.add(name);
        walk(schema.$defs[name]);
      }
      for (const [name, inner] of Object.entries(part.properties ?? {})) {
        names.add(name);
        walk(inner);
      }
      for (const inner of part.anyOf ?? []) walk(inner);
      walk(part.additionalProperties);
      walk(part.items === false ? undefined : part.items);
    };
    walk(schema_);
    return names;
  };

  test('the topic carries the state’s fields and no token field', () => {
    const topic = schema.topics[ACCOUNT_TOPIC];
    assert.equal(topic.scope, 'account');
    assert.equal(topic.kind, 'state');
    assert.deepEqual([...fieldsOf(topic.data)].sort(), [
      'checkedAt',
      'email',
      'emailVerified',
      'finishing',
      'kind',
      'name',
      'plan',
      'problem',
      'since',
      'uid',
      'user',
    ]);
    // Nor does anything a method answers.
    for (const name of METHODS) {
      for (const field of fieldsOf(schema.methods[name].result)) {
        assert.doesNotMatch(field, /token|secret|verifier|code/i, name);
      }
    }
  });

  test('every state the service tells fits the schema, and none holds a token', async () => {
    const on = rig();
    await on.signIn();
    await on.call('account.signOut');
    const off = rig({ env: OFF });
    await off.account.start();
    const states = [...on.told, ...off.told];
    assert.deepEqual([...new Set(states.map((state) => state.kind))].sort(), [
      'signedIn',
      'signedOut',
      'signingIn',
      'unavailable',
    ]);
    const { data } = schema.topics[ACCOUNT_TOPIC];
    for (const state of states) {
      assert.deepEqual(validate(schema, data, state), [], state.kind);
    }
    assert.equal(holdsToken(states), false);
  });
});
