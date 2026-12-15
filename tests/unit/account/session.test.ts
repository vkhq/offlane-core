// SPDX-License-Identifier: GPL-3.0-or-later
// The session store against a fake service, a fake sealer and a clock the
// tests run themselves: nothing here touches the network or waits for real
// time. The tokens are made-up strings, odd enough that finding one in a
// file or a state can't be chance.
import assert from 'node:assert/strict';
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  AccountRestError,
  type FirebaseRestConfig,
  FIRESTORE_BASE,
  IDENTITY_BASE,
  type RestFetch,
  TOKEN_BASE,
} from '../../../src/account/firebaseRest';
import {
  AccountSession,
  parseKept,
  parseState,
  REFRESH_EARLY_MS,
  REFRESH_FLOOR_MS,
  refreshDelay,
  RETRY_FIRST_MS,
  RETRY_LONGEST_MS,
  retryDelay,
  SESSION_FILE,
  type SessionSealer,
  type SessionState,
  type SessionTimers,
  STATE_FILE,
} from '../../../src/account/session';

const ID = 'id-token-Kp3.made-up.for-tests';
const REFRESH = 'refresh-token-Vw5/made+up=for tests';
const ID_2 = 'id-token-Ht2.made-up.second';
const ID_3 = 'id-token-Qd7.made-up.third';
const REFRESH_2 = 'refresh-token-Lm9.made-up.second';
const TOKENS = [ID, REFRESH, ID_2, ID_3, REFRESH_2];
const UID = 'uid-one';
const HOUR = 3_600_000;
const START = 1_800_000_000_000;

/** A clock and timers that move only when a test says so. */
function fakeClock() {
  let now = START;
  let next = 1;
  const waiting = new Map<number, { at: number; fn: () => void }>();
  const timers: SessionTimers = {
    set: (fn, ms) => {
      waiting.set(next, { at: now + ms, fn });
      return next++;
    },
    clear: (timer) => void waiting.delete(timer as number),
  };
  return {
    now: () => now,
    timers,
    /** How many timers are waiting, and when the soonest is due. */
    count: () => waiting.size,
    /** Moves the clock on without running a timer, as sleep does. */
    jump(ms: number) {
      now += ms;
    },
    due: () => Math.min(...[...waiting.values()].map((t) => t.at)) - now,
    /** Moves the clock on, running each timer that comes due, in order. */
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const first = [...waiting.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!first) break;
        waiting.delete(first[0]);
        now = first[1].at;
        first[1].fn();
        await settle();
      }
      now = end;
    },
  };
}

/** The sessions a test made, so it can wait for all they began. */
let made: AccountSession[] = [];

/** A few turns of the loop: enough for a request to reach the fake. */
async function turns() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

/** Lets everything already begun finish, the files' writes included. */
async function settle() {
  for (let i = 0; i < 3; i++) {
    await turns();
    for (const session of made) await session.settled();
  }
}

/** Stands in for the Keychain: reversible, and its output isn't the input. */
function fakeSealer(): SessionSealer & { ready: boolean } {
  const sealer = {
    ready: true,
    available: async () => sealer.ready,
    encrypt: async (text: string) =>
      Buffer.from(Buffer.from(`sealed:${text}`).map((b) => b ^ 0x5a)),
    decrypt: async (data: Buffer) => {
      const text = Buffer.from(data.map((b) => b ^ 0x5a)).toString();
      if (!text.startsWith('sealed:')) throw new Error('not sealed');
      return text.slice(7);
    },
  };
  return sealer;
}

type Answer = { status: number; body: unknown } | 'down';

/** A service whose answers a test sets, and which keeps what it was asked. */
function fakeService() {
  const service = {
    calls: [] as { url: string; body: string }[],
    token: {
      status: 200,
      body: {
        id_token: ID_2,
        refresh_token: REFRESH,
        expires_in: '3600',
        user_id: UID,
      },
    } as Answer,
    lookup: {
      status: 200,
      body: {
        users: [
          { localId: UID, email: 'person@example.com', emailVerified: true },
        ],
      },
    } as Answer,
    /** Held answers, for a test that acts while a request is under way. */
    gate: null as Promise<void> | null,
    refreshes: () =>
      service.calls.filter((c) => c.url.startsWith(TOKEN_BASE)).length,
    lookups: () =>
      service.calls.filter((c) => c.url.startsWith(IDENTITY_BASE)).length,
  };
  const fetch: RestFetch = async (url, init) => {
    service.calls.push({ url, body: init.body ?? '' });
    if (service.gate) await service.gate;
    const answer = url.startsWith(TOKEN_BASE) ? service.token : service.lookup;
    if (answer === 'down') throw new Error('network down');
    return {
      ok: answer.status < 300,
      status: answer.status,
      text: async () => JSON.stringify(answer.body),
    };
  };
  const config: FirebaseRestConfig = {
    fetch,
    apiKey: 'test-web-key',
    projectId: 'demo-project',
    identityBase: IDENTITY_BASE,
    tokenBase: TOKEN_BASE,
    firestoreBase: FIRESTORE_BASE,
  };
  return { service, config };
}

/** The refresh token a request to the token service carried. */
const sent = (body: string) => new URLSearchParams(body).get('refresh_token');

const refused = (code: string): Answer => ({
  status: 400,
  body: { error: { code: 400, message: code } },
});

let dir = '';
beforeEach(async () => {
  made = [];
  // realpath, as the temporary folder is reached through a link on macOS.
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-account-')));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setUp() {
  const clock = fakeClock();
  const sealer = fakeSealer();
  const { service, config } = fakeService();
  const make = () => {
    const session = new AccountSession({
      dir,
      sealer,
      rest: config,
      now: clock.now,
      timers: clock.timers,
    });
    made.push(session);
    return session;
  };
  return { clock, sealer, service, make, session: make() };
}

const signIn = (session: AccountSession) =>
  session.adopt({ idToken: ID, refreshToken: REFRESH, expiresIn: 3600 });

const files = async () => (await readdir(dir)).sort();

function signedIn(state: SessionState) {
  assert.equal(state.kind, 'signedIn');
  return state as Extract<SessionState, { kind: 'signedIn' }>;
}

describe('the waits', () => {
  test('a token is replaced five minutes before it runs out', () => {
    assert.equal(refreshDelay(HOUR), HOUR - REFRESH_EARLY_MS);
    assert.equal(refreshDelay(60_000), REFRESH_FLOOR_MS);
    assert.equal(refreshDelay(0), REFRESH_FLOOR_MS);
  });

  test('each failure waits twice as long, up to half an hour', () => {
    assert.equal(retryDelay(1), RETRY_FIRST_MS);
    assert.equal(retryDelay(2), 2 * RETRY_FIRST_MS);
    assert.equal(retryDelay(3), 4 * RETRY_FIRST_MS);
    assert.equal(retryDelay(20), RETRY_LONGEST_MS);
    assert.equal(retryDelay(5000), RETRY_LONGEST_MS);
    assert.equal(retryDelay(0), RETRY_FIRST_MS);
  });
});

describe('what the files may hold', () => {
  const good = {
    kind: 'signedIn',
    user: { uid: UID, email: null, name: 'A Person', emailVerified: false },
    plan: 'free',
    checkedAt: 5,
    problem: null,
  };
  const text = (state: unknown, v = 1) => JSON.stringify({ v, state });

  test('a state is read back as it was written', () => {
    assert.deepEqual(parseState(text(good)), good);
  });

  test('anything else in the file is not passed on', () => {
    const state = parseState(
      text({
        ...good,
        idToken: ID,
        user: { ...good.user, refreshToken: REFRESH },
      }),
    );
    assert.deepEqual(state, good);
  });

  test('a state that isn’t one is refused', () => {
    const bad: unknown[] = [
      { ...good, kind: 'signedOut' },
      { ...good, kind: 'signingIn' },
      { ...good, plan: 'paid' },
      { ...good, problem: 'broken' },
      { ...good, checkedAt: '5' },
      { ...good, checkedAt: -1 },
      { ...good, user: { ...good.user, uid: '' } },
      { ...good, user: { ...good.user, uid: 7 } },
      { ...good, user: { ...good.user, email: 7 } },
      { ...good, user: { ...good.user, emailVerified: 'yes' } },
      { ...good, user: null },
      null,
      [],
    ];
    for (const state of bad) assert.equal(parseState(text(state)), null);
    assert.equal(parseState(text(good, 2)), null);
    assert.equal(parseState('{'), null);
    assert.equal(parseState(''), null);
    assert.equal(parseState('null'), null);
  });

  test('a kept token needs its owner beside it', () => {
    const kept = { v: 1, refreshToken: REFRESH, uid: UID };
    assert.deepEqual(parseKept(JSON.stringify(kept)), {
      refreshToken: REFRESH,
      uid: UID,
    });
    for (const bad of [
      { ...kept, v: 2 },
      { ...kept, uid: '' },
      { ...kept, refreshToken: '' },
      { v: 1, refreshToken: REFRESH },
      [],
      null,
    ])
      assert.equal(parseKept(JSON.stringify(bad)), null);
    assert.equal(parseKept(REFRESH), null);
  });
});

describe('signing in', () => {
  test('keeps the refresh token sealed and the state without a token', async () => {
    const { session, sealer, clock } = setUp();
    const seen: SessionState[] = [];
    session.subscribe((state) => seen.push(state));
    const state = signedIn(await signIn(session));
    assert.deepEqual(state, {
      kind: 'signedIn',
      user: {
        uid: UID,
        email: 'person@example.com',
        name: null,
        emailVerified: true,
      },
      plan: 'free',
      checkedAt: START,
      problem: null,
    });
    assert.deepEqual(seen, [state]);
    assert.deepEqual(await files(), [SESSION_FILE, STATE_FILE]);

    const sealed = await readFile(path.join(dir, SESSION_FILE));
    const stateFile = await readFile(path.join(dir, STATE_FILE), 'utf8');
    for (const token of TOKENS) {
      assert.ok(!sealed.includes(token));
      assert.ok(!stateFile.includes(token));
      assert.ok(!JSON.stringify(seen).includes(token));
    }
    assert.deepEqual(parseKept(await sealer.decrypt(sealed)), {
      refreshToken: REFRESH,
      uid: UID,
    });
    assert.equal(await session.idToken(), ID);
    assert.equal(clock.count(), 1);
    assert.equal(clock.due(), HOUR - REFRESH_EARLY_MS);
  });

  test('is refused, with nothing kept, when the token can’t be sealed', async () => {
    const { session, sealer, service, clock } = setUp();
    sealer.ready = false;
    await assert.rejects(signIn(session), AccountRestError);
    assert.deepEqual(session.state(), { kind: 'signedOut' });
    assert.deepEqual(await files(), []);
    assert.equal(service.calls.length, 0);
    assert.equal(clock.count(), 0);
  });

  test('is refused, with nothing kept, when the person can’t be looked up', async () => {
    const { session, service, clock } = setUp();
    service.lookup = 'down';
    await assert.rejects(signIn(session), (error: AccountRestError) => {
      assert.equal(error.kind, 'offline');
      for (const token of TOKENS) assert.ok(!error.message.includes(token));
      return true;
    });
    assert.deepEqual(session.state(), { kind: 'signedOut' });
    assert.deepEqual(await files(), []);
    assert.equal(clock.count(), 0);
  });

  test('a failed sign-in ends the session that was there', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    service.lookup = refused('USER_DISABLED');
    await assert.rejects(signIn(session), AccountRestError);
    assert.deepEqual(session.state(), { kind: 'signedOut' });
    assert.deepEqual(await files(), []);
    assert.equal(clock.count(), 0);
    await assert.rejects(session.idToken(), AccountRestError);
  });

  test('a disk that fails gives an error that names no path', async () => {
    const { clock, sealer } = setUp();
    // A file where the folder should be: nothing can be written in it.
    const blocked = path.join(dir, 'blocked');
    await writeFile(blocked, '');
    const { config } = fakeService();
    const session = new AccountSession({
      dir: path.join(blocked, 'account'),
      sealer,
      rest: config,
      now: clock.now,
      timers: clock.timers,
    });
    await assert.rejects(signIn(session), (error: Error) => {
      assert.ok(error instanceof AccountRestError);
      assert.ok(!error.message.includes(dir));
      return true;
    });
    assert.deepEqual(session.state(), { kind: 'signedOut' });
    assert.equal(clock.count(), 0);
  });
});

describe('refreshing', () => {
  test('happens five minutes before the token runs out, and again after', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    await clock.advance(HOUR - REFRESH_EARLY_MS - 1);
    assert.equal(service.refreshes(), 0);
    await clock.advance(1);
    assert.equal(service.refreshes(), 1);
    assert.match(service.calls.at(-1)!.body, /grant_type=refresh_token/);
    assert.equal(await session.idToken(), ID_2);
    const state = signedIn(session.state());
    assert.equal(state.checkedAt, START + HOUR - REFRESH_EARLY_MS);
    assert.equal(state.problem, null);
    // A planned refresh only gets a token: the person isn't looked up.
    assert.equal(service.lookups(), 1);
    assert.equal(clock.count(), 1);
    assert.equal(clock.due(), HOUR - REFRESH_EARLY_MS);

    service.token = {
      status: 200,
      body: {
        id_token: ID_3,
        refresh_token: REFRESH,
        expires_in: '3600',
        user_id: UID,
      },
    };
    await clock.advance(HOUR - REFRESH_EARLY_MS);
    assert.equal(service.refreshes(), 2);
    assert.equal(await session.idToken(), ID_3);
  });

  test('on demand asks now and looks the person up again', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    await clock.advance(1000);
    service.lookup = {
      status: 200,
      body: {
        users: [{ localId: UID, email: 'new@example.com', displayName: 'New' }],
      },
    };
    const state = signedIn(await session.refreshNow());
    assert.equal(service.refreshes(), 1);
    assert.deepEqual(state.user, {
      uid: UID,
      email: 'new@example.com',
      name: 'New',
      emailVerified: false,
    });
    assert.equal(state.checkedAt, START + 1000);
    assert.equal(
      parseState(await readFile(path.join(dir, STATE_FILE), 'utf8'))?.user.name,
      'New',
    );
    // The one timer is the next planned refresh, counted from now.
    assert.equal(clock.count(), 1);
    assert.equal(clock.due(), HOUR - REFRESH_EARLY_MS);
  });

  test('two askers at once share one request', async () => {
    const { session, service } = setUp();
    await signIn(session);
    await Promise.all([session.refreshNow(), session.refreshNow()]);
    assert.equal(service.refreshes(), 1);
  });

  test('a new refresh token replaces the kept one', async () => {
    const { session, service, sealer } = setUp();
    await signIn(session);
    service.token = {
      status: 200,
      body: {
        id_token: ID_2,
        refresh_token: REFRESH_2,
        expires_in: '3600',
        user_id: UID,
      },
    };
    await session.refreshNow();
    const sealed = await readFile(path.join(dir, SESSION_FILE));
    assert.equal(
      parseKept(await sealer.decrypt(sealed))?.refreshToken,
      REFRESH_2,
    );
    await session.refreshNow();
    assert.equal(
      sent(service.calls.findLast((c) => c.url.startsWith(TOKEN_BASE))!.body),
      REFRESH_2,
    );
    assert.deepEqual(await files(), [SESSION_FILE, STATE_FILE]);
  });

  test('on wake, only a token that is due is replaced', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    await session.wake();
    assert.equal(service.refreshes(), 0);
    // Asleep past the time: the timer never ran, but the clock moved on.
    clock.jump(HOUR - REFRESH_EARLY_MS);
    await session.wake();
    assert.equal(service.refreshes(), 1);
    assert.equal(await session.idToken(), ID_2);
    // One timer, for the new token: the one slept through is gone.
    assert.equal(clock.count(), 1);
    assert.equal(clock.due(), HOUR - REFRESH_EARLY_MS);
  });

  test('a token handed out is never one about to run out', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    // The service is down when the planned refresh comes, and stays down.
    service.token = 'down';
    await clock.advance(HOUR - REFRESH_EARLY_MS);
    // The old token still has minutes left, so it is still good to use.
    assert.equal(await session.idToken(), ID);
    await clock.advance(REFRESH_EARLY_MS);
    await assert.rejects(session.idToken(), (error: AccountRestError) => {
      assert.equal(error.kind, 'offline');
      return true;
    });
  });
});

describe('offline', () => {
  test('keeps the person signed in, says so, and tries again more slowly', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    service.token = 'down';
    await clock.advance(HOUR - REFRESH_EARLY_MS);
    let state = signedIn(session.state());
    assert.equal(state.problem, 'offline');
    assert.equal(state.checkedAt, START);
    assert.equal(
      parseState(await readFile(path.join(dir, STATE_FILE), 'utf8'))?.problem,
      'offline',
    );
    assert.deepEqual(await files(), [SESSION_FILE, STATE_FILE]);
    assert.equal(clock.due(), RETRY_FIRST_MS);

    await clock.advance(RETRY_FIRST_MS);
    assert.equal(service.refreshes(), 2);
    assert.equal(clock.due(), 2 * RETRY_FIRST_MS);
    await clock.advance(2 * RETRY_FIRST_MS);
    assert.equal(service.refreshes(), 3);
    assert.equal(clock.due(), 4 * RETRY_FIRST_MS);
    assert.equal(clock.count(), 1);

    // Back online: the next try clears the problem and the slow waits.
    service.token = {
      status: 200,
      body: {
        id_token: ID_2,
        refresh_token: REFRESH,
        expires_in: '3600',
        user_id: UID,
      },
    };
    await clock.advance(4 * RETRY_FIRST_MS);
    state = signedIn(session.state());
    assert.equal(state.problem, null);
    assert.equal(state.checkedAt, clock.now());
    assert.equal(await session.idToken(), ID_2);
    assert.equal(clock.due(), HOUR - REFRESH_EARLY_MS);

    service.token = 'down';
    await clock.advance(HOUR - REFRESH_EARLY_MS);
    assert.equal(clock.due(), RETRY_FIRST_MS);
  });

  test('waking tries again at once', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    service.token = 'down';
    await session.refreshNow();
    assert.equal(signedIn(session.state()).problem, 'offline');
    service.token = {
      status: 200,
      body: {
        id_token: ID_2,
        refresh_token: REFRESH,
        expires_in: '3600',
        user_id: UID,
      },
    };
    await session.wake();
    assert.equal(signedIn(session.state()).problem, null);
    assert.equal(clock.count(), 1);
  });

  test('a throttled or broken answer is tried again too', async () => {
    for (const answer of [
      refused('TOO_MANY_ATTEMPTS_TRY_LATER'),
      { status: 500, body: {} },
    ]) {
      const { session, service, clock } = setUp();
      await signIn(session);
      service.token = answer;
      await session.refreshNow();
      assert.equal(signedIn(session.state()).problem, 'offline');
      assert.deepEqual(await files(), [SESSION_FILE, STATE_FILE]);
      assert.equal(clock.due(), RETRY_FIRST_MS);
    }
  });

  test('a lookup that fails after a good refresh changes nothing', async () => {
    const { session, service } = setUp();
    const before = signedIn(await signIn(session));
    service.lookup = 'down';
    const state = signedIn(await session.refreshNow());
    assert.equal(state.problem, null);
    assert.deepEqual(state.user, before.user);
    assert.equal(await session.idToken(), ID_2);
  });
});

describe('a refused refresh', () => {
  for (const code of [
    'TOKEN_EXPIRED',
    'USER_DISABLED',
    'USER_NOT_FOUND',
    'INVALID_REFRESH_TOKEN',
  ]) {
    test(`${code} forgets the tokens and keeps the state, with the problem`, async () => {
      const { session, service, clock, make } = setUp();
      const before = signedIn(await signIn(session));
      service.token = refused(code);
      await clock.advance(HOUR - REFRESH_EARLY_MS);
      const state = signedIn(session.state());
      assert.deepEqual(state, { ...before, problem: 'signInAgain' });
      assert.deepEqual(await files(), [STATE_FILE]);
      assert.equal(clock.count(), 0);
      await assert.rejects(session.idToken(), (error: AccountRestError) => {
        assert.equal(error.kind, 'signInAgain');
        return true;
      });
      // Nothing is asked again, now or after a restart.
      const asked = service.calls.length;
      await session.refreshNow();
      await session.wake();
      const again = make();
      assert.deepEqual(await again.start(), state);
      await settle();
      assert.equal(service.calls.length, asked);
      assert.equal(clock.count(), 0);
    });
  }

  test('a lookup that says the person is gone ends it the same way', async () => {
    const { session, service } = setUp();
    await signIn(session);
    service.lookup = refused('USER_NOT_FOUND');
    const state = signedIn(await session.refreshNow());
    assert.equal(state.problem, 'signInAgain');
    assert.deepEqual(await files(), [STATE_FILE]);
  });

  test('signing in again clears the problem', async () => {
    const { session, service } = setUp();
    await signIn(session);
    service.token = refused('TOKEN_EXPIRED');
    await session.refreshNow();
    const state = signedIn(await signIn(session));
    assert.equal(state.problem, null);
    assert.deepEqual(await files(), [SESSION_FILE, STATE_FILE]);
  });
});

describe('starting again', () => {
  test('shows the last state at once, then asks the service', async () => {
    const { session, service, clock, make } = setUp();
    const before = signedIn(await signIn(session));
    session.stop();
    assert.equal(clock.count(), 0);
    await clock.advance(10_000);

    const again = make();
    assert.deepEqual(await again.start(), before);
    await settle();
    assert.equal(service.refreshes(), 1);
    assert.equal(
      sent(service.calls.find((c) => c.url.startsWith(TOKEN_BASE))!.body),
      REFRESH,
    );
    assert.equal(signedIn(again.state()).checkedAt, START + 10_000);
    assert.equal(await again.idToken(), ID_2);
    assert.equal(clock.count(), 1);
  });

  test('with nothing kept, nobody is signed in and nothing is asked', async () => {
    const { session, service, clock } = setUp();
    assert.deepEqual(await session.start(), { kind: 'signedOut' });
    await session.refreshNow();
    await session.wake();
    assert.equal(service.calls.length, 0);
    assert.equal(clock.count(), 0);
    assert.deepEqual(await files(), []);
    await assert.rejects(session.idToken(), AccountRestError);
  });

  test('a Keychain that isn’t ready leaves the files for when it is', async () => {
    const { session, sealer, service, make } = setUp();
    await signIn(session);
    session.stop();
    sealer.ready = false;
    const again = make();
    assert.equal(signedIn(await again.start()).problem, 'offline');
    await settle();
    assert.equal(service.refreshes(), 0);
    assert.deepEqual(await files(), [SESSION_FILE, STATE_FILE]);
    sealer.ready = true;
    assert.equal(signedIn(await again.refreshNow()).problem, null);
    assert.equal(service.refreshes(), 1);
  });
});

describe('a corrupt file', () => {
  const cases: Record<string, (sealer: SessionSealer) => Promise<void>> = {
    'a session file that can’t be opened': async () =>
      writeFile(path.join(dir, SESSION_FILE), 'not sealed at all'),
    'an empty session file': async () =>
      writeFile(path.join(dir, SESSION_FILE), ''),
    'a session file that opens to something else': async (sealer) =>
      writeFile(path.join(dir, SESSION_FILE), await sealer.encrypt('{"v":1}')),
    'a session file kept for someone else': async (sealer) =>
      writeFile(
        path.join(dir, SESSION_FILE),
        await sealer.encrypt(
          JSON.stringify({ v: 1, refreshToken: REFRESH, uid: 'uid-other' }),
        ),
      ),
    'a state file that isn’t JSON': async () =>
      writeFile(path.join(dir, STATE_FILE), '{"v":1,"state":'),
    'a state file of another shape': async () =>
      writeFile(
        path.join(dir, STATE_FILE),
        '{"v":1,"state":{"kind":"signedIn"}}',
      ),
    'a state file far too large': async () =>
      writeFile(path.join(dir, STATE_FILE), Buffer.alloc(200_000, 0x20)),
    'a missing state file': async () => rm(path.join(dir, STATE_FILE)),
  };
  // The file each of these spoils so it can't be read: it is set aside as
  // it was. The others can be read, but say nobody is signed in here.
  const damaged: Record<string, string> = {
    'a session file that can’t be opened': SESSION_FILE,
    'an empty session file': SESSION_FILE,
    'a session file that opens to something else': SESSION_FILE,
    'a state file that isn’t JSON': STATE_FILE,
    'a state file of another shape': STATE_FILE,
    'a state file far too large': STATE_FILE,
  };
  for (const [name, spoil] of Object.entries(cases)) {
    test(`${name} means signed out, and both files are removed`, async () => {
      const { session, sealer, service, clock, make } = setUp();
      await signIn(session);
      session.stop();
      await spoil(sealer);
      const spoilt = damaged[name];
      const bytes = spoilt
        ? await readFile(path.join(dir, spoilt))
        : Buffer.alloc(0);
      const asked = service.calls.length;
      const again = make();
      assert.deepEqual(await again.start(), { kind: 'signedOut' });
      await settle();
      const left = await files();
      if (spoilt) {
        assert.equal(left.length, 1, left.join());
        assert.ok(left[0].startsWith(`${spoilt}.unreadable-`));
        assert.deepEqual(await readFile(path.join(dir, left[0])), bytes);
      } else {
        assert.deepEqual(left, []);
      }
      assert.equal(service.calls.length, asked);
      assert.equal(clock.count(), 0);
    });
  }

  test('a token that turns out to be someone else’s signs out', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    service.token = {
      status: 200,
      body: {
        id_token: ID_2,
        refresh_token: REFRESH,
        expires_in: '3600',
        user_id: 'uid-other',
      },
    };
    assert.deepEqual(await session.refreshNow(), { kind: 'signedOut' });
    assert.deepEqual(await files(), []);
    assert.equal(clock.count(), 0);
    await assert.rejects(session.idToken(), AccountRestError);
  });
});

describe('signing out', () => {
  test('leaves no file, no timer and no token', async () => {
    const { session, service, clock, make } = setUp();
    const seen: SessionState[] = [];
    await signIn(session);
    session.subscribe((state) => seen.push(state));
    // Stray halves of a write are the session's too.
    await writeFile(path.join(dir, `${SESSION_FILE}.tmp`), 'x');
    await writeFile(path.join(dir, `${STATE_FILE}.tmp`), 'x');
    await session.signOut();
    assert.deepEqual(seen, [{ kind: 'signedOut' }]);
    assert.deepEqual(await files(), []);
    assert.equal(clock.count(), 0);
    await assert.rejects(session.idToken(), AccountRestError);

    const asked = service.calls.length;
    await session.refreshNow();
    await session.wake();
    await clock.advance(10 * HOUR);
    assert.equal(service.calls.length, asked);
    assert.deepEqual(await make().start(), { kind: 'signedOut' });
  });

  test('while offline and waiting to try again, stops the tries', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    service.token = 'down';
    await session.refreshNow();
    assert.equal(clock.count(), 1);
    await session.signOut();
    const asked = service.calls.length;
    await clock.advance(10 * HOUR);
    assert.equal(service.calls.length, asked);
    assert.deepEqual(await files(), []);
  });

  test('after a refused refresh, removes the state that was kept', async () => {
    const { session, service } = setUp();
    await signIn(session);
    service.token = refused('TOKEN_EXPIRED');
    await session.refreshNow();
    assert.deepEqual(await files(), [STATE_FILE]);
    await session.signOut();
    assert.deepEqual(await files(), []);
    assert.deepEqual(session.state(), { kind: 'signedOut' });
  });

  test('a refresh that comes back afterwards changes nothing', async () => {
    const { session, service, clock } = setUp();
    await signIn(session);
    let open = () => {};
    service.gate = new Promise((resolve) => (open = resolve));
    const refreshing = session.refreshNow();
    await turns();
    assert.equal(service.refreshes(), 1);
    await session.signOut();
    open();
    assert.deepEqual(await refreshing, { kind: 'signedOut' });
    await settle();
    assert.deepEqual(await files(), []);
    assert.equal(clock.count(), 0);
    await assert.rejects(session.idToken(), AccountRestError);
  });

  test('a refused refresh that comes back afterwards writes nothing', async () => {
    const { session, service } = setUp();
    await signIn(session);
    service.token = refused('TOKEN_EXPIRED');
    let open = () => {};
    service.gate = new Promise((resolve) => (open = resolve));
    const refreshing = session.refreshNow();
    await turns();
    await session.signOut();
    open();
    await refreshing;
    await settle();
    assert.deepEqual(await files(), []);
  });

  test('a sign-in still being kept is dropped, and leaves nothing', async () => {
    const { session, service, clock } = setUp();
    let open = () => {};
    service.gate = new Promise((resolve) => (open = resolve));
    const adopting = signIn(session);
    await turns();
    await session.signOut();
    open();
    await assert.rejects(adopting, AccountRestError);
    await settle();
    assert.deepEqual(session.state(), { kind: 'signedOut' });
    assert.deepEqual(await files(), []);
    assert.equal(clock.count(), 0);
  });

  test('before anything was read still removes what was kept', async () => {
    const { session, make } = setUp();
    await signIn(session);
    session.stop();
    const again = make();
    await again.signOut();
    assert.deepEqual(await files(), []);
  });

  test('leaves alone what else is in the folder', async () => {
    const { session } = setUp();
    await signIn(session);
    await writeFile(path.join(dir, 'other'), 'kept');
    await session.signOut();
    assert.deepEqual(await files(), ['other']);
  });
});

describe('a sign-in a newer Offlane kept', () => {
  test('is left as it is, with nobody signed in, until the person signs out', async () => {
    const { session, make } = setUp();
    await signIn(session);
    const file = path.join(dir, STATE_FILE);
    const newer = JSON.stringify({ v: 2, state: { kind: 'somethingNew' } });
    await writeFile(file, newer);
    const sealed = await readFile(path.join(dir, SESSION_FILE));
    const again = make();
    assert.equal((await again.start()).kind, 'signedOut');
    await signIn(again).catch(() => {});
    assert.equal(await readFile(file, 'utf8'), newer);
    assert.deepEqual(await readFile(path.join(dir, SESSION_FILE)), sealed);
    // Signing out is the person's to ask: nothing of it is left.
    await again.signOut();
    assert.deepEqual(await files(), []);
  });
});
