// SPDX-License-Identifier: GPL-3.0-or-later
// Each call is checked for the request it makes and for how it reads the
// answer, against a fake `fetch`: nothing here touches the network. The
// tokens are made-up strings, long and odd enough that finding one in an
// error's text can't be chance.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  AccountRestError,
  documentPath,
  errorCodeOf,
  errorKindOf,
  type FirebaseRestConfig,
  FIRESTORE_BASE,
  getDocument,
  IDENTITY_BASE,
  lookup,
  patchDocument,
  refresh,
  type RestFetch,
  signInWithCustomToken,
  TOKEN_BASE,
} from '../../../src/account/firebaseRest';

const CUSTOM = 'custom-token-Zq8.made-up.for-tests';
const ID = 'id-token-Kp3.made-up.for-tests';
const REFRESH = 'refresh-token-Vw5/made+up=for tests';
const NEW_ID = 'id-token-Ht2.made-up.second';
const NEW_REFRESH = 'refresh-token-Lm9.made-up.second';
const TOKENS = [CUSTOM, ID, REFRESH, NEW_ID, NEW_REFRESH];
const KEY = 'test-web-key';

type Call = { url: string; init: Parameters<RestFetch>[1] };
type Answer = { status?: number; body?: unknown; text?: string };

/** A config whose `fetch` answers with `answer` and keeps what it was
 *  asked, or throws what `answer` throws. */
function fake(answer: Answer | (() => never)): {
  config: FirebaseRestConfig;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetch: RestFetch = async (url, init) => {
    calls.push({ url, init });
    if (typeof answer === 'function') return answer();
    const status = answer.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => answer.text ?? JSON.stringify(answer.body ?? {}),
    };
  };
  return {
    config: {
      fetch,
      apiKey: KEY,
      projectId: 'demo-project',
      identityBase: IDENTITY_BASE,
      tokenBase: TOKEN_BASE,
      firestoreBase: FIRESTORE_BASE,
    },
    calls,
  };
}

/** The error a call ends with. */
async function failure(run: Promise<unknown>): Promise<AccountRestError> {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof AccountRestError);
    return error;
  }
  return assert.fail('Missing expected rejection.');
}

/** The sign-in service's error answer. */
const identityError = (message: string, status = 400) => ({
  status,
  body: { error: { code: status, message, errors: [{ message }] } },
});

const DOCUMENTS = `${FIRESTORE_BASE}/projects/demo-project/databases/(default)/documents`;

describe('trading a custom token for a session', () => {
  test('the request, and the tokens read from the answer', async () => {
    const { config, calls } = fake({
      body: { idToken: ID, refreshToken: REFRESH, expiresIn: '3600' },
    });
    assert.deepEqual(await signInWithCustomToken(config, CUSTOM), {
      idToken: ID,
      refreshToken: REFRESH,
      expiresIn: 3600,
    });
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(
      url,
      `${IDENTITY_BASE}/accounts:signInWithCustomToken?key=${KEY}`,
    );
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, { 'Content-Type': 'application/json' });
    assert.deepEqual(JSON.parse(init.body ?? ''), {
      token: CUSTOM,
      returnSecureToken: true,
    });
    // A redirect is never followed, and the request is given a time limit.
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
  });

  test('the base address is the one passed in, as for an emulator', async () => {
    const { config, calls } = fake({
      body: { idToken: ID, refreshToken: REFRESH, expiresIn: '3600' },
    });
    const base = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';
    await signInWithCustomToken({ ...config, identityBase: base }, CUSTOM);
    assert.equal(
      calls[0].url,
      `${base}/accounts:signInWithCustomToken?key=${KEY}`,
    );
  });

  test('an answer missing a part is refused', async () => {
    for (const body of [
      {},
      { idToken: ID, refreshToken: REFRESH },
      { idToken: ID, expiresIn: '3600' },
      { idToken: '', refreshToken: REFRESH, expiresIn: '3600' },
      { idToken: ID, refreshToken: REFRESH, expiresIn: 'soon' },
      { idToken: ID, refreshToken: REFRESH, expiresIn: '0' },
      { idToken: 7, refreshToken: REFRESH, expiresIn: '3600' },
    ]) {
      const error = await failure(
        signInWithCustomToken(fake({ body }).config, CUSTOM),
      );
      assert.equal(error.kind, 'other');
    }
  });

  test('no token to send: refused before any request', async () => {
    const { config, calls } = fake({});
    for (const bad of ['', undefined, 7])
      assert.equal(
        (await failure(signInWithCustomToken(config, bad as string))).kind,
        'other',
      );
    assert.equal(calls.length, 0);
  });
});

describe('refreshing a session', () => {
  test('the request is a form, and the answer’s names are read', async () => {
    const { config, calls } = fake({
      body: {
        id_token: NEW_ID,
        refresh_token: NEW_REFRESH,
        expires_in: '3600',
        user_id: 'uid-1',
        token_type: 'Bearer',
        project_id: '123',
      },
    });
    assert.deepEqual(await refresh(config, REFRESH), {
      idToken: NEW_ID,
      refreshToken: NEW_REFRESH,
      expiresIn: 3600,
      uid: 'uid-1',
    });
    const [{ url, init }] = calls;
    assert.equal(url, `${TOKEN_BASE}/token?key=${KEY}`);
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, {
      'Content-Type': 'application/x-www-form-urlencoded',
    });
    // The token is encoded as a form field, whatever characters it holds.
    const form = new URLSearchParams(init.body);
    assert.deepEqual(
      [...form],
      [
        ['grant_type', 'refresh_token'],
        ['refresh_token', REFRESH],
      ],
    );
    assert.ok(!(init.body ?? '').includes(' '));
  });

  test('each code that ends a session means: sign in again', async () => {
    for (const code of [
      'TOKEN_EXPIRED',
      'USER_DISABLED',
      'USER_NOT_FOUND',
      'INVALID_REFRESH_TOKEN',
    ]) {
      const error = await failure(
        refresh(fake(identityError(code)).config, REFRESH),
      );
      assert.equal(error.kind, 'signInAgain', code);
      assert.equal(error.code, code);
      assert.equal(error.status, 400);
    }
  });
});

describe('looking the person up', () => {
  test('the request, and the person read from the answer', async () => {
    const { config, calls } = fake({
      body: {
        users: [
          {
            localId: 'uid-1',
            email: 'person@example.com',
            displayName: 'A Person',
            emailVerified: true,
            passwordHash: 'not-wanted',
          },
        ],
      },
    });
    assert.deepEqual(await lookup(config, ID), {
      uid: 'uid-1',
      email: 'person@example.com',
      name: 'A Person',
      emailVerified: true,
    });
    const [{ url, init }] = calls;
    assert.equal(url, `${IDENTITY_BASE}/accounts:lookup?key=${KEY}`);
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body ?? ''), { idToken: ID });
  });

  test('no email, no name and nothing said of the email being checked', async () => {
    const { config } = fake({ body: { users: [{ localId: 'uid-1' }] } });
    assert.deepEqual(await lookup(config, ID), {
      uid: 'uid-1',
      email: null,
      name: null,
      emailVerified: false,
    });
  });

  test('an answer with nobody in it is refused', async () => {
    for (const body of [{}, { users: [] }, { users: [{}] }, { users: 'x' }])
      assert.equal(
        (await failure(lookup(fake({ body }).config, ID))).kind,
        'other',
      );
  });
});

describe('reading a document', () => {
  test('the request carries the token as the bearer, and nowhere else', async () => {
    const { config, calls } = fake({
      body: {
        name: 'projects/demo-project/databases/(default)/documents/users/uid-1',
        fields: {
          email: { stringValue: 'person@example.com' },
          plan: { stringValue: 'free' },
          createdAt: { timestampValue: '2026-12-07T10:00:00Z' },
        },
        createTime: '2026-12-07T10:00:00Z',
      },
    });
    assert.deepEqual(await getDocument(config, 'users/uid-1', ID), {
      email: 'person@example.com',
      plan: 'free',
      createdAt: new Date('2026-12-07T10:00:00Z'),
    });
    const [{ url, init }] = calls;
    assert.equal(url, `${DOCUMENTS}/users/uid-1`);
    assert.equal(init.method, 'GET');
    assert.deepEqual(init.headers, { Authorization: `Bearer ${ID}` });
    assert.equal(init.body, undefined);
    assert.ok(!url.includes(ID));
  });

  test('a document that isn’t there is null; one with no fields is empty', async () => {
    const missing = fake({
      status: 404,
      body: { error: { code: 404, message: 'x', status: 'NOT_FOUND' } },
    });
    assert.equal(
      await getDocument(missing.config, 'entitlements/uid-1', ID),
      null,
    );
    assert.deepEqual(
      await getDocument(fake({ body: { name: 'n' } }).config, 'users/u', ID),
      {},
    );
  });

  test('a 404 that isn’t Firestore’s own is an error, not an empty account', async () => {
    const error = await failure(
      getDocument(
        fake({ status: 404, text: 'Not Found' }).config,
        'users/u',
        ID,
      ),
    );
    assert.equal(error.kind, 'other');
    assert.equal(error.status, 404);
  });

  test('refused by the rules: an error with the service’s code', async () => {
    const error = await failure(
      getDocument(
        fake({
          status: 403,
          body: {
            error: {
              code: 403,
              message: 'Missing or insufficient permissions.',
              status: 'PERMISSION_DENIED',
            },
          },
        }).config,
        'users/someone-else',
        ID,
      ),
    );
    assert.equal(error.kind, 'other');
    assert.equal(error.code, 'PERMISSION_DENIED');
    assert.equal(error.status, 403);
  });

  test('fields that aren’t in the typed form are refused', async () => {
    const { config } = fake({ body: { fields: { plan: 'free' } } });
    assert.equal(
      (await failure(getDocument(config, 'users/u', ID))).kind,
      'other',
    );
  });

  test('a path is a collection and an id, with nothing that steps out', async () => {
    assert.equal(documentPath('users/a b'), 'users/a%20b');
    assert.equal(
      documentPath('users/u/devices/d?x=1'),
      'users/u/devices/d%3Fx%3D1',
    );
    const { config, calls } = fake({});
    for (const bad of [
      '',
      'users',
      'users/',
      '/users/u',
      'users//u',
      'users/..',
      '../u',
      'users/u/devices',
      'users/./x/y',
    ])
      assert.equal(
        (await failure(getDocument(config, bad, ID))).kind,
        'other',
        bad,
      );
    assert.equal(calls.length, 0);
  });
});

describe('writing a document', () => {
  test('a plain write is a PATCH of typed fields, held to the mask', async () => {
    const { config, calls } = fake({ body: { name: 'n', fields: {} } });
    assert.equal(
      await patchDocument(
        config,
        'users/uid-1',
        { fields: { name: 'A Person' }, updateMask: ['name'] },
        ID,
      ),
      undefined,
    );
    const [{ url, init }] = calls;
    assert.equal(url, `${DOCUMENTS}/users/uid-1?updateMask.fieldPaths=name`);
    assert.equal(init.method, 'PATCH');
    assert.deepEqual(init.headers, {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ID}`,
    });
    assert.deepEqual(JSON.parse(init.body ?? ''), {
      fields: { name: { stringValue: 'A Person' } },
    });
  });

  test('each masked field is named, and a precondition goes with them', async () => {
    const { config, calls } = fake({});
    await patchDocument(
      config,
      'users/u/devices/d',
      {
        fields: { os: 'macOS 26', arch: 'arm64' },
        updateMask: ['os', 'arch', 'info.build'],
        exists: true,
      },
      ID,
    );
    const url = new URL(calls[0].url);
    assert.equal(url.pathname.endsWith('/documents/users/u/devices/d'), true);
    assert.deepEqual(url.searchParams.getAll('updateMask.fieldPaths'), [
      'os',
      'arch',
      'info.build',
    ]);
    assert.equal(url.searchParams.get('currentDocument.exists'), 'true');
  });

  test('a write that needs the server’s time is a commit of one write', async () => {
    const { config, calls } = fake({ body: { writeResults: [{}] } });
    await patchDocument(
      config,
      'users/u/devices/d',
      {
        fields: { os: 'macOS 26' },
        updateMask: ['os'],
        serverTimestamps: ['firstSeen', 'lastSeen'],
        exists: false,
      },
      ID,
    );
    const [{ url, init }] = calls;
    assert.equal(url, `${DOCUMENTS}:commit`);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, `Bearer ${ID}`);
    assert.deepEqual(JSON.parse(init.body ?? ''), {
      writes: [
        {
          update: {
            name: 'projects/demo-project/databases/(default)/documents/users/u/devices/d',
            fields: { os: { stringValue: 'macOS 26' } },
          },
          updateMask: { fieldPaths: ['os'] },
          updateTransforms: [
            { fieldPath: 'firstSeen', setToServerValue: 'REQUEST_TIME' },
            { fieldPath: 'lastSeen', setToServerValue: 'REQUEST_TIME' },
          ],
          currentDocument: { exists: false },
        },
      ],
    });
  });

  test('a field name that would need quoting, or a value with no form: refused unsent', async () => {
    const { config, calls } = fake({});
    const patches = [
      { fields: {}, updateMask: ['a&b=c'] },
      { fields: {}, updateMask: ['`a`'] },
      { fields: {}, updateMask: [''] },
      { fields: {}, updateMask: ['a'], serverTimestamps: ['b c'] },
      { fields: { a: undefined }, updateMask: ['a'] },
    ];
    for (const patch of patches)
      assert.equal(
        (await failure(patchDocument(config, 'users/u', patch, ID))).kind,
        'other',
      );
    assert.equal(
      (
        await failure(
          patchDocument(config, 'users/..', { fields: {}, updateMask: [] }, ID),
        )
      ).kind,
      'other',
    );
    assert.equal(calls.length, 0);
  });

  test('a refused write says so with the service’s code', async () => {
    const { config } = fake({
      status: 409,
      body: {
        error: {
          code: 409,
          message: 'Document already exists: projects/…',
          status: 'ALREADY_EXISTS',
        },
      },
    });
    const error = await failure(
      patchDocument(
        config,
        'users/u',
        { fields: {}, updateMask: [], exists: false },
        ID,
      ),
    );
    assert.equal(error.kind, 'other');
    assert.equal(error.code, 'ALREADY_EXISTS');
  });
});

describe('what a failure is called', () => {
  test('the code is a bare word from the answer, never a sentence', () => {
    const of = (error: unknown) => errorCodeOf({ error });
    assert.equal(of({ message: 'TOKEN_EXPIRED' }), 'TOKEN_EXPIRED');
    assert.equal(
      of({ message: 'TOO_MANY_ATTEMPTS_TRY_LATER : Try again later.' }),
      'TOO_MANY_ATTEMPTS_TRY_LATER',
    );
    assert.equal(
      of({
        message: 'Missing or insufficient permissions.',
        status: 'PERMISSION_DENIED',
      }),
      'PERMISSION_DENIED',
    );
    assert.equal(of({ message: 'Missing or insufficient permissions.' }), null);
    assert.equal(of({ message: `INVALID_CUSTOM_TOKEN${ID}` }), null);
    assert.equal(of({ message: ID, status: ID }), null);
    assert.equal(of({ message: 7, status: {} }), null);
    assert.equal(of('TOKEN_EXPIRED'), null);
    assert.equal(errorCodeOf(null), null);
    assert.equal(errorCodeOf('TOKEN_EXPIRED'), null);
    assert.equal(errorCodeOf({ error: 'TOKEN_EXPIRED' }), null);
  });

  test('each code and status has its kind', () => {
    assert.equal(errorKindOf(400, 'TOKEN_EXPIRED'), 'signInAgain');
    assert.equal(errorKindOf(400, 'USER_DISABLED'), 'signInAgain');
    assert.equal(errorKindOf(400, 'USER_NOT_FOUND'), 'signInAgain');
    assert.equal(errorKindOf(400, 'INVALID_REFRESH_TOKEN'), 'signInAgain');
    assert.equal(errorKindOf(400, 'TOO_MANY_ATTEMPTS_TRY_LATER'), 'throttled');
    assert.equal(errorKindOf(400, 'QUOTA_EXCEEDED'), 'throttled');
    assert.equal(errorKindOf(429, 'RESOURCE_EXHAUSTED'), 'throttled');
    assert.equal(errorKindOf(429, null), 'throttled');
    // Nothing else ends the session: an unknown code is never "sign in again".
    assert.equal(errorKindOf(400, 'INVALID_CUSTOM_TOKEN'), 'other');
    assert.equal(errorKindOf(400, 'INVALID_ID_TOKEN'), 'other');
    assert.equal(errorKindOf(401, 'UNAUTHENTICATED'), 'other');
    assert.equal(errorKindOf(403, 'PERMISSION_DENIED'), 'other');
    assert.equal(errorKindOf(500, null), 'other');
    assert.equal(errorKindOf(503, 'UNAVAILABLE'), 'other');
  });

  test('throttled, by the code or by the status', async () => {
    const byCode = await failure(
      signInWithCustomToken(
        fake(identityError('TOO_MANY_ATTEMPTS_TRY_LATER : Try again later.'))
          .config,
        CUSTOM,
      ),
    );
    assert.equal(byCode.kind, 'throttled');
    assert.equal(byCode.code, 'TOO_MANY_ATTEMPTS_TRY_LATER');
    const byStatus = await failure(
      getDocument(
        fake({ status: 429, text: 'slow down' }).config,
        'users/u',
        ID,
      ),
    );
    assert.equal(byStatus.kind, 'throttled');
    assert.equal(byStatus.code, null);
  });

  test('no network, or no answer in time: offline', async () => {
    const down = fake(() => {
      throw new TypeError(`fetch failed for ${TOKEN_BASE}/token?key=${KEY}`);
    });
    const error = await failure(refresh(down.config, REFRESH));
    assert.equal(error.kind, 'offline');
    assert.equal(error.code, null);
    assert.equal(error.status, null);
    assert.equal(error.cause, undefined);

    const late = fake(() => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    assert.equal((await failure(lookup(late.config, ID))).kind, 'offline');

    // An answer that stops part-way is the network's failure too.
    const { config } = fake({});
    const cut: RestFetch = async () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw new TypeError('terminated');
      },
    });
    assert.equal(
      (await failure(lookup({ ...config, fetch: cut }, ID))).kind,
      'offline',
    );
  });

  test('an answer that isn’t JSON, or a server’s own failure: other', async () => {
    const page = fake({ text: '<html>Sign in to the network</html>' });
    assert.equal((await failure(refresh(page.config, REFRESH))).kind, 'other');
    const broken = await failure(
      refresh(fake({ status: 500, text: 'Internal error' }).config, REFRESH),
    );
    assert.equal(broken.kind, 'other');
    assert.equal(broken.status, 500);
  });
});

describe('tokens stay out of errors', () => {
  /** Everything of an error that could be shown, logged or sent on. */
  const everything = (error: AccountRestError): string =>
    [
      error.message,
      error.stack,
      String(error),
      JSON.stringify(error),
      JSON.stringify(
        Object.getOwnPropertyNames(error).map((name) =>
          String((error as unknown as Record<string, unknown>)[name]),
        ),
      ),
      String(error.cause),
    ].join('\n');

  /** Answers and failures that quote every token back. */
  const quoting: (Answer | (() => never))[] = [
    identityError(`INVALID_CUSTOM_TOKEN : ${TOKENS.join(' ')}`),
    identityError(TOKENS.join(' ')),
    {
      status: 400,
      body: { error: { message: 'x', status: TOKENS.join('_') } },
    },
    { status: 401, text: TOKENS.join(' ') },
    { status: 200, text: `not json ${TOKENS.join(' ')}` },
    { status: 200, body: { echoed: TOKENS } },
    () => {
      throw new Error(`request failed: ${TOKENS.join(' ')} key=${KEY}`);
    },
  ];

  test('whatever the answer quotes, no call’s error holds a token or the key', async () => {
    for (const answer of quoting) {
      const calls = (config: FirebaseRestConfig) => [
        signInWithCustomToken(config, CUSTOM),
        refresh(config, REFRESH),
        lookup(config, ID),
        getDocument(config, 'users/u/devices/d', ID).then((found) => {
          // The one answer that reads as a document with no fields.
          if (found !== null) throw new AccountRestError('other');
        }),
        patchDocument(
          config,
          'users/u',
          { fields: { a: 1 }, updateMask: ['a'] },
          ID,
        ).then(() => {
          throw new AccountRestError('other');
        }),
      ];
      for (const call of calls(fake(answer).config)) {
        const shown = everything(await failure(call));
        for (const secret of [...TOKENS, KEY])
          assert.ok(!shown.includes(secret), secret);
      }
    }
  });

  test('a message is one of four fixed sentences', async () => {
    const messages = new Set<string>();
    for (const answer of [
      identityError('TOKEN_EXPIRED'),
      identityError('WHATEVER_ELSE'),
      { status: 429 },
      () => {
        throw new Error('down');
      },
    ] as (Answer | (() => never))[])
      messages.add(
        (await failure(refresh(fake(answer).config, REFRESH))).message,
      );
    assert.deepEqual([...messages].sort(), [
      'Sign in again to keep using your account.',
      'Something went wrong with your account. Try again.',
      'The account service could not be reached. Check your connection.',
      'Too many tries. Wait a little, then try again.',
    ]);
  });
});
