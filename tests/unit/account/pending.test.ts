// SPDX-License-Identifier: GPL-3.0-or-later
// The browser sign-in's waiting side, against a fake `fetch`, a fake clock
// and a fake timer: nothing here touches the network or waits. The code and
// the tokens are made-up strings, odd enough that finding one in an error's
// text can't be chance.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  AccountRestError,
  type FirebaseRestConfig,
  IDENTITY_BASE,
  type RestFetch,
} from '../../../src/account/firebaseRest';
import {
  createPendingSignIn,
  hostingOrigin,
  type PendingSignIn,
  SIGN_IN_LIMIT_MS,
  SignInRefusedError,
} from '../../../src/account/pending';
import { challengeOf, sameSecret } from '../../../src/account/pkce';

const HOSTING = 'https://demo-project.web.app';
const EXCHANGE = `${HOSTING}/api/exchangeDesktopCode`;
const CODE = 'code-Rj4_made-up-for-tests';
const CUSTOM = 'custom-token-Zq8.made-up.for-tests';
const ID = 'id-token-Kp3.made-up.for-tests';
const REFRESH = 'refresh-token-Vw5.made-up.for-tests';
const OTHER_STATE = 'A'.repeat(43);

type Call = { url: string; init: Parameters<RestFetch>[1] };
type Answer = { status?: number; body?: unknown; text?: string };

const SESSION: Answer = {
  body: { idToken: ID, refreshToken: REFRESH, expiresIn: '3600' },
};

type Rig = {
  pending: PendingSignIn;
  calls: Call[];
  /** Moves the clock, running any timer that falls due. */
  advance: (ms: number) => void;
  /** Moves the clock only, as a Mac that slept does to its timers. */
  sleep: (ms: number) => void;
  timers: () => number;
  expired: () => number;
  /** How often a link was taken, each with the waiting sign-in as it was
   *  seen at that moment. */
  taken: ({ since: number; taken: boolean } | null)[];
  compared: [string, string][];
  /** Answers held back until `release` is called. */
  hold: () => void;
  release: () => void;
};

/** A sign-in whose trade is answered by `exchange`, then `session`. */
function rig(
  exchange: Answer | (() => never) = { body: { customToken: CUSTOM } },
  session: Answer = SESSION,
): Rig {
  const calls: Call[] = [];
  let clock = 1_000_000;
  let timers: { at: number; run: () => void }[] = [];
  let expired = 0;
  const taken: ({ since: number; taken: boolean } | null)[] = [];
  const compared: [string, string][] = [];
  let gate: Promise<void> | null = null;
  let open: () => void = () => {};

  const fetch: RestFetch = async (url, init) => {
    calls.push({ url, init });
    if (gate !== null) await gate;
    const answer = url === EXCHANGE ? exchange : session;
    if (typeof answer === 'function') return answer();
    const status = answer.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => answer.text ?? JSON.stringify(answer.body ?? {}),
    };
  };
  const rest: FirebaseRestConfig = {
    fetch,
    apiKey: 'test-web-key',
    projectId: 'demo-project',
    identityBase: IDENTITY_BASE,
    tokenBase: 'https://token.invalid/v1',
    firestoreBase: 'https://firestore.invalid/v1',
  };
  const pending = createPendingSignIn({
    rest,
    hostingBase: HOSTING,
    now: () => clock,
    sameState: (given, kept) => {
      compared.push([given, kept]);
      return sameSecret(given, kept);
    },
    setTimer: (run, ms) => {
      const timer = { at: clock + ms, run };
      timers.push(timer);
      return () => {
        timers = timers.filter((one) => one !== timer);
      };
    },
    onExpired: () => {
      expired += 1;
    },
    onTaken: () => {
      taken.push(pending.waiting());
    },
  });
  return {
    pending,
    calls,
    advance(ms) {
      clock += ms;
      for (const timer of timers.filter((one) => one.at <= clock)) {
        timers = timers.filter((one) => one !== timer);
        timer.run();
      }
    },
    sleep(ms) {
      clock += ms;
    },
    timers: () => timers.length,
    expired: () => expired,
    taken,
    compared,
    hold() {
      gate = new Promise((resolve) => {
        open = resolve;
      });
    },
    release() {
      open();
      gate = null;
    },
  };
}

/** The parts of a sign-in address. */
function parts(url: string): { state: string; challenge: string } {
  const parsed = new URL(url);
  return {
    state: parsed.searchParams.get('state') ?? '',
    challenge: parsed.searchParams.get('challenge') ?? '',
  };
}

async function refusal(run: Promise<unknown>): Promise<SignInRefusedError> {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof SignInRefusedError);
    return error;
  }
  return assert.fail('the hand-back was not refused');
}

async function restError(run: Promise<unknown>): Promise<AccountRestError> {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof AccountRestError);
    return error;
  }
  return assert.fail('the trade did not fail');
}

/** No error may quote what a link or an answer carried. */
function assertQuiet(error: Error, ...secrets: string[]): void {
  const text = `${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error)}`;
  for (const secret of secrets) assert.equal(text.includes(secret), false);
  assert.equal(error.cause, undefined);
}

describe('starting a sign-in', () => {
  test('gives the hosted page with a state and a challenge', () => {
    const { pending, calls, timers } = rig();
    assert.equal(pending.waiting(), null);
    const { url } = pending.begin();
    const parsed = new URL(url);
    assert.equal(parsed.origin, HOSTING);
    assert.equal(parsed.pathname, '/sign-in');
    assert.deepEqual(
      [...parsed.searchParams.keys()],
      ['state', 'challenge', 'v'],
    );
    assert.equal(parsed.searchParams.get('v'), '2');
    assert.match(parts(url).state, /^[A-Za-z0-9_-]{43}$/);
    assert.match(parts(url).challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(pending.waiting(), {
      since: 1_000_000,
      taken: false,
    });
    assert.equal(timers(), 1);
    // Starting asks nothing of the network.
    assert.equal(calls.length, 0);
  });

  test('the address holds the challenge, never the verifier', async () => {
    const { pending, calls } = rig();
    const { url } = pending.begin();
    const { state, challenge } = parts(url);
    await pending.finish({ code: CODE, state });
    const sent = JSON.parse(calls[0].init.body ?? '{}') as {
      verifier: string;
    };
    assert.equal(challengeOf(sent.verifier), challenge);
    assert.equal(url.includes(sent.verifier), false);
    assert.notEqual(sent.verifier, state);
  });

  test('a second start cancels the first', async () => {
    const { pending, calls, timers } = rig();
    const first = parts(pending.begin().url);
    const second = parts(pending.begin().url);
    assert.notEqual(first.state, second.state);
    assert.notEqual(first.challenge, second.challenge);
    assert.equal(timers(), 1);
    const error = await refusal(
      pending.finish({ code: CODE, state: first.state }),
    );
    assert.equal(error.reason, 'notWaiting');
    assert.equal(calls.length, 0);
    await pending.finish({ code: CODE, state: second.state });
  });

  test('only a safe hosting address is taken', () => {
    assert.equal(
      hostingOrigin('https://demo.web.app/'),
      'https://demo.web.app',
    );
    assert.equal(
      hostingOrigin('http://localhost:5000'),
      'http://localhost:5000',
    );
    assert.equal(
      hostingOrigin('http://127.0.0.1:5000'),
      'http://127.0.0.1:5000',
    );
    for (const bad of [
      'http://demo.web.app',
      'https://user:pass@demo.web.app',
      'https://demo.web.app/elsewhere',
      'https://demo.web.app/?next=1',
      'https://demo.web.app/#part',
      'file:///tmp/page',
      'not an address',
      '',
    ])
      assert.throws(() => hostingOrigin(bad), bad);
  });
});

describe('finishing a sign-in', () => {
  test('trades the code and the verifier for a session', async () => {
    const { pending, calls, timers } = rig();
    const { state } = parts(pending.begin().url);
    const tokens = await pending.finish({ code: CODE, state });
    assert.deepEqual(tokens, {
      idToken: ID,
      refreshToken: REFRESH,
      expiresIn: 3600,
    });
    assert.equal(calls.length, 2);

    const [exchange, signIn] = calls;
    assert.equal(exchange.url, EXCHANGE);
    assert.equal(exchange.init.method, 'POST');
    assert.equal(exchange.init.redirect, 'error');
    assert.deepEqual(exchange.init.headers, {
      'Content-Type': 'application/json',
    });
    const sent = JSON.parse(exchange.init.body ?? '{}') as object;
    assert.deepEqual(Object.keys(sent), ['code', 'verifier']);
    assert.equal((sent as { code: string }).code, CODE);
    // Neither secret rides in the address.
    assert.equal(exchange.url.includes(CODE), false);

    assert.equal(
      signIn.url,
      `${IDENTITY_BASE}/accounts:signInWithCustomToken?key=test-web-key`,
    );
    assert.deepEqual(JSON.parse(signIn.init.body ?? '{}'), {
      token: CUSTOM,
      returnSecureToken: true,
    });

    assert.equal(pending.waiting(), null);
    assert.equal(timers(), 0);
  });

  test('a state that is not the waiting one is refused, and it still waits', async () => {
    const { pending, calls, compared } = rig();
    const { state } = parts(pending.begin().url);
    const error = await refusal(
      pending.finish({ code: CODE, state: OTHER_STATE }),
    );
    assert.equal(error.reason, 'notWaiting');
    assertQuiet(error, CODE, OTHER_STATE, state);
    assert.equal(calls.length, 0);
    assert.deepEqual(pending.waiting(), {
      since: 1_000_000,
      taken: false,
    });
    // The right link still works afterwards.
    await pending.finish({ code: CODE, state });
    assert.equal(calls.length, 2);
    // Both went through the comparer that takes the same time either way.
    assert.deepEqual(compared, [
      [OTHER_STATE, state],
      [state, state],
    ]);
  });

  test('the comparer alone decides whether a state matches', async () => {
    const calls: string[] = [];
    const pending = createPendingSignIn({
      rest: {
        fetch: async (url) => {
          calls.push(url);
          throw new Error('unreachable');
        },
        apiKey: 'k',
        projectId: 'p',
        identityBase: IDENTITY_BASE,
        tokenBase: 'https://token.invalid/v1',
        firestoreBase: 'https://firestore.invalid/v1',
      },
      hostingBase: HOSTING,
      sameState: () => false,
    });
    const { state } = parts(pending.begin().url);
    await refusal(pending.finish({ code: CODE, state }));
    assert.equal(calls.length, 0);
  });

  test('nothing is waiting: refused without a request', async () => {
    const { pending, calls } = rig();
    const error = await refusal(
      pending.finish({ code: CODE, state: OTHER_STATE }),
    );
    assert.equal(error.reason, 'notWaiting');
    assert.equal(calls.length, 0);
  });

  test('a link of the wrong shape is refused before anything is compared', async () => {
    const { pending, calls, compared } = rig();
    const { state } = parts(pending.begin().url);
    for (const link of [
      { code: 'short', state },
      { code: `${CODE}?x=1`, state },
      { code: 'a'.repeat(513), state },
      { code: undefined, state },
      { code: [CODE], state },
      { code: CODE, state: 'short' },
      { code: CODE, state: `${state} ` },
      { code: CODE, state: null },
      { code: CODE, state: { toString: () => state } },
    ])
      await refusal(pending.finish(link));
    assert.equal(calls.length, 0);
    assert.equal(compared.length, 0);
    assert.deepEqual(pending.waiting(), {
      since: 1_000_000,
      taken: false,
    });
  });

  test('a second hand-back after a finished one is refused', async () => {
    const { pending, calls } = rig();
    const { state } = parts(pending.begin().url);
    await pending.finish({ code: CODE, state });
    const error = await refusal(pending.finish({ code: CODE, state }));
    assert.equal(error.reason, 'notWaiting');
    assert.equal(calls.length, 2);
  });

  test('a state is taken once, even while its trade is on its way', async () => {
    const r = rig();
    const { state } = parts(r.pending.begin().url);
    r.hold();
    const first = r.pending.finish({ code: CODE, state });
    const error = await refusal(r.pending.finish({ code: CODE, state }));
    assert.equal(error.reason, 'notWaiting');
    // Still signing in until the first one ends.
    assert.deepEqual(r.pending.waiting(), { since: 1_000_000, taken: true });
    r.release();
    await first;
    assert.equal(r.calls.length, 2);
  });

  test('after ten minutes the sign-in is gone', async () => {
    const { pending, calls, advance, expired, timers } = rig();
    const { state } = parts(pending.begin().url);
    advance(SIGN_IN_LIMIT_MS - 1);
    assert.deepEqual(pending.waiting(), {
      since: 1_000_000,
      taken: false,
    });
    assert.equal(expired(), 0);
    advance(1);
    assert.equal(pending.waiting(), null);
    assert.equal(expired(), 1);
    assert.equal(timers(), 0);
    const error = await refusal(pending.finish({ code: CODE, state }));
    assert.equal(error.reason, 'notWaiting');
    assert.equal(calls.length, 0);
  });

  test('a timer that runs late does not stretch the limit', async () => {
    const { pending, calls, sleep, expired, timers } = rig();
    const { state } = parts(pending.begin().url);
    sleep(SIGN_IN_LIMIT_MS);
    assert.equal(pending.waiting(), null);
    const error = await refusal(pending.finish({ code: CODE, state }));
    assert.equal(error.reason, 'expired');
    assert.equal(calls.length, 0);
    assert.equal(expired(), 1);
    assert.equal(timers(), 0);
    // Gone for good, not only late.
    assert.equal(
      (await refusal(pending.finish({ code: CODE, state }))).reason,
      'notWaiting',
    );
  });

  test('a new sign-in gets its own ten minutes', () => {
    const { pending, advance, expired } = rig();
    pending.begin();
    advance(SIGN_IN_LIMIT_MS - 1);
    pending.begin();
    advance(SIGN_IN_LIMIT_MS - 1);
    assert.notEqual(pending.waiting(), null);
    assert.equal(expired(), 0);
    advance(1);
    assert.equal(pending.waiting(), null);
    assert.equal(expired(), 1);
  });

  test('cancel forgets the sign-in and its timer', async () => {
    const { pending, calls, advance, expired, timers } = rig();
    const { state } = parts(pending.begin().url);
    pending.cancel();
    assert.equal(pending.waiting(), null);
    assert.equal(timers(), 0);
    const error = await refusal(pending.finish({ code: CODE, state }));
    assert.equal(error.reason, 'notWaiting');
    assert.equal(calls.length, 0);
    advance(SIGN_IN_LIMIT_MS);
    assert.equal(expired(), 0);
    // Cancelling with nothing waiting is fine.
    pending.cancel();
  });

  test('a believed link is told at once, before its trade is answered', async () => {
    const r = rig();
    const { state } = parts(r.pending.begin().url);
    r.hold();
    const finishing = r.pending.finish({ code: CODE, state });
    // Told synchronously, as the state is taken, with no request answered.
    assert.deepEqual(r.taken, [{ since: 1_000_000, taken: true }]);
    assert.deepEqual(r.pending.waiting(), { since: 1_000_000, taken: true });
    r.release();
    await finishing;
    assert.equal(r.taken.length, 1);
    assert.equal(r.pending.waiting(), null);
  });

  test('a refused link is never told as taken', async () => {
    const r = rig();
    const { state } = parts(r.pending.begin().url);
    await refusal(r.pending.finish({ code: 'short', state }));
    await refusal(r.pending.finish({ code: CODE, state: OTHER_STATE }));
    assert.deepEqual(r.taken, []);
    assert.deepEqual(r.pending.waiting(), { since: 1_000_000, taken: false });
    r.sleep(SIGN_IN_LIMIT_MS);
    await refusal(r.pending.finish({ code: CODE, state }));
    assert.deepEqual(r.taken, []);
    assert.equal(r.calls.length, 0);
  });

  test('cancelled while the trade is on its way: no session is given', async () => {
    const r = rig();
    const { state } = parts(r.pending.begin().url);
    r.hold();
    const finishing = r.pending.finish({ code: CODE, state });
    r.pending.cancel();
    assert.equal(r.pending.waiting(), null);
    r.release();
    const error = await refusal(finishing);
    assert.equal(error.reason, 'cancelled');
    assertQuiet(error, CODE, CUSTOM, ID, REFRESH);
  });

  test('replaced while the trade is on its way: the new one still waits', async () => {
    const r = rig();
    const first = parts(r.pending.begin().url);
    r.hold();
    const finishing = r.pending.finish({ code: CODE, state: first.state });
    const second = parts(r.pending.begin().url);
    r.release();
    assert.equal((await refusal(finishing)).reason, 'cancelled');
    assert.notEqual(r.pending.waiting(), null);
    await r.pending.finish({ code: CODE, state: second.state });
  });
});

describe('a trade that fails', () => {
  test('refused by the service: signed out, and the sign-in is gone', async () => {
    const { pending, calls, timers } = rig({
      status: 400,
      body: { error: { message: `no such code ${CODE}`, status: 'NOT_FOUND' } },
    });
    const { state } = parts(pending.begin().url);
    const error = await restError(pending.finish({ code: CODE, state }));
    assert.equal(error.kind, 'other');
    assert.equal(error.status, 400);
    assertQuiet(error, CODE, state);
    // Only the trade was asked: no session was made.
    assert.equal(calls.length, 1);
    assert.equal(pending.waiting(), null);
    assert.equal(timers(), 0);
    assert.equal(
      (await refusal(pending.finish({ code: CODE, state }))).reason,
      'notWaiting',
    );
  });

  test('too many tries is told apart', async () => {
    const { pending } = rig({ status: 429, text: 'slow down' });
    const { state } = parts(pending.begin().url);
    const error = await restError(pending.finish({ code: CODE, state }));
    assert.equal(error.kind, 'throttled');
  });

  test('no network: offline, and nothing of the request is kept', async () => {
    const { pending } = rig(() => {
      throw new Error(`could not send ${CODE} to ${EXCHANGE}`);
    });
    const { state } = parts(pending.begin().url);
    const error = await restError(pending.finish({ code: CODE, state }));
    assert.equal(error.kind, 'offline');
    assertQuiet(error, CODE, EXCHANGE);
    assert.equal(pending.waiting(), null);
  });

  test('an answer without a custom token is refused', async () => {
    for (const answer of [
      { body: {} },
      { body: { customToken: '' } },
      { body: { customToken: 7 } },
      { body: [CUSTOM] },
      { text: 'not json' },
      { text: '' },
    ]) {
      const { pending, calls } = rig(answer);
      const { state } = parts(pending.begin().url);
      const error = await restError(pending.finish({ code: CODE, state }));
      assert.equal(error.kind, 'other');
      assert.equal(calls.length, 1);
      assert.equal(pending.waiting(), null);
    }
  });

  test('the session is refused: signed out, and the sign-in is gone', async () => {
    const { pending, calls } = rig(undefined, {
      status: 400,
      body: { error: { message: 'INVALID_CUSTOM_TOKEN' } },
    });
    const { state } = parts(pending.begin().url);
    const error = await restError(pending.finish({ code: CODE, state }));
    assert.equal(error.code, 'INVALID_CUSTOM_TOKEN');
    assertQuiet(error, CUSTOM, CODE);
    assert.equal(calls.length, 2);
    assert.equal(pending.waiting(), null);
  });
});
