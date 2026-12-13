// SPDX-License-Identifier: GPL-3.0-or-later
// The rules `hello` is judged by, without a socket: its shape, the version,
// which program may claim which kind, the app's challenge, keys and the
// development secret, and the store that keeps the app's secret sealed.

import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
  appSecretStore,
  DEV_SECRET_ENV,
  devSecretFrom,
  handshake,
  HandshakeRefused,
  negotiate,
  peerMayClaim,
  proofFor,
  proofMatches,
  readHello,
  type FoundGrant,
  type HandshakeEnv,
  type Refusal,
  type Sealer,
} from '../src/transport/handshake';
import type { PeerInfo } from '../src/transport/peer';

let root = '';
before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'olc-hs-')));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const secret = randomBytes(32);
const launcherSecret = randomBytes(32);
const devSecret = randomBytes(32);
const nonce = randomBytes(32);
const connection = 'conn1';
const KEY = 'olk_test_key_value';

const grant: FoundGrant = {
  id: 'g1',
  name: 'Claude',
  scopes: ['catalog.read', 'tools.run', 'jobs.own'],
};

const env = (over: Partial<HandshakeEnv> = {}): HandshakeEnv => ({
  packaged: true,
  version: '1.2.0',
  appSecret: async () => secret,
  launcherSecret: async () => launcherSecret,
  devSecret: () => devSecret,
  grants: (key) => (key === KEY ? grant : null),
  ...over,
});

const peer = (code: PeerInfo['code']): PeerInfo => ({
  uid: 501,
  pid: 42,
  code,
});

const proof = (
  over: { nonce?: Buffer; connection?: string; secret?: Buffer } = {},
) =>
  proofFor(
    over.secret ?? secret,
    over.nonce ?? nonce,
    over.connection ?? connection,
  ).toString('hex');

/** The launcher's answer, made with its own secret. */
const launcherProof = (over: { nonce?: Buffer; connection?: string } = {}) =>
  proof({ ...over, secret: launcherSecret });

const appHello = (over: Record<string, unknown> = {}) => ({
  protocol: [1, 1],
  client: 'app',
  version: '2.0.0',
  build: 'packaged',
  proof: proof(),
  ...over,
});

const bridgeHello = (over: Record<string, unknown> = {}) => ({
  protocol: [1, 1],
  client: 'mcp',
  version: '1.0.0',
  build: 'packaged',
  key: KEY,
  ...over,
});

const judge = (
  hello: unknown,
  code: PeerInfo['code'] = 'own',
  over: Partial<HandshakeEnv> = {},
) => handshake(hello, { peer: peer(code), nonce, connection }, env(over));

const refused = async (promise: Promise<unknown>, why: Refusal) => {
  await assert.rejects(
    promise,
    (error) => error instanceof HandshakeRefused && error.why === why,
  );
};

test('the proof is HMAC-SHA256 of the nonce then the connection id', () => {
  const expected = createHmac('sha256', secret)
    .update(Buffer.concat([nonce, Buffer.from(connection)]))
    .digest('hex');
  assert.equal(proof(), expected);
  assert.ok(proofMatches(secret, nonce, connection, expected));
  assert.ok(!proofMatches(secret, nonce, 'conn2', expected));
  assert.ok(!proofMatches(randomBytes(32), nonce, connection, expected));
  // A secret of the wrong length is never trusted, even with its own proof.
  const short = randomBytes(16);
  assert.ok(
    !proofMatches(
      short,
      nonce,
      connection,
      proofFor(short, nonce, connection).toString('hex'),
    ),
  );
  assert.ok(!proofMatches(secret, nonce, connection, expected.toUpperCase()));
});

test('hello must have exactly the known fields, each of the right kind', () => {
  assert.equal(readHello(appHello()).client, 'app');
  const bad: unknown[] = [
    null,
    [],
    'hello',
    appHello({ extra: true }),
    appHello({ protocol: [2, 1] }),
    appHello({ protocol: [0, 1] }),
    appHello({ protocol: [1] }),
    appHello({ protocol: [1, 1.5] }),
    appHello({ protocol: '1' }),
    appHello({ client: 7 }),
    appHello({ client: '' }),
    appHello({ version: 'x'.repeat(65) }),
    appHello({ version: 'a\nb' }),
    appHello({ build: 'other' }),
    appHello({ build: undefined }),
    appHello({ proof: 'zz' }),
    appHello({ proof: 'A'.repeat(64) }),
    appHello({ dev: 12 }),
    bridgeHello({ key: '' }),
    bridgeHello({ key: 'k'.repeat(257) }),
    bridgeHello({ host: { name: 'x', other: 1 } }),
    bridgeHello({ host: { team: 'T' } }),
  ];
  for (const value of bad) {
    assert.throws(
      () => readHello(value),
      (error) => error instanceof HandshakeRefused && error.why === 'bad-hello',
      JSON.stringify(value),
    );
  }
});

test('the highest version both speak is chosen', () => {
  assert.equal(negotiate([1, 1]), 1);
  assert.equal(negotiate([1, 4]), 1);
  assert.equal(negotiate([1, 3], { lowest: 1, highest: 2 }), 2);
  assert.equal(negotiate([2, 3], { lowest: 1, highest: 1 }), null);
  assert.equal(negotiate([1, 1], { lowest: 2, highest: 3 }), null);
});

test('each kind may be claimed only by its own program', () => {
  assert.ok(peerMayClaim('own', 'offlane', true));
  assert.ok(!peerMayClaim('bridge', 'offlane', true));
  assert.ok(!peerMayClaim('unknown', 'offlane', true));
  assert.ok(peerMayClaim('bridge', 'bridge', true));
  assert.ok(!peerMayClaim('own', 'bridge', true));
  // The launcher only from Offlane's launcher: never the app's binary, the
  // bridge or anything unplaced, and neither of those from the launcher.
  assert.ok(peerMayClaim('launcher', 'launcher', true));
  for (const code of ['own', 'bridge', 'unknown'] as const) {
    assert.ok(!peerMayClaim(code, 'launcher', true), code);
  }
  assert.ok(!peerMayClaim('launcher', 'offlane', true));
  assert.ok(!peerMayClaim('launcher', 'bridge', true));
  // A development core can't read signatures: an unplaced peer goes on to
  // the development secret, a misplaced one does not.
  assert.ok(peerMayClaim('unknown', 'offlane', false));
  assert.ok(peerMayClaim('unknown', 'launcher', false));
  assert.ok(peerMayClaim('launcher', 'launcher', false));
  assert.ok(!peerMayClaim('bridge', 'offlane', false));
  assert.ok(!peerMayClaim('own', 'bridge', false));
  assert.ok(!peerMayClaim('own', 'launcher', false));
  assert.ok(!peerMayClaim('bridge', 'launcher', false));
  assert.ok(!peerMayClaim('launcher', 'offlane', false));
  assert.ok(!peerMayClaim('launcher', 'bridge', false));
});

test('the app with the right proof gets the app’s scopes', async () => {
  const admitted = await judge(appHello());
  assert.deepEqual(admitted.principal, { kind: 'app' });
  assert.equal(admitted.welcome.principal.kind, 'app');
  assert.equal(admitted.welcome.protocol, 1);
  assert.equal(admitted.welcome.core, '1.2.0');
  assert.equal(admitted.welcome.connection, connection);
  assert.ok(admitted.scopes.has('launcher'));
  assert.ok(admitted.scopes.has('grants.manage'));
  assert.ok(!admitted.scopes.has('files.granted'));
  assert.deepEqual(new Set(admitted.welcome.scopes), admitted.scopes);
});

test('the app is refused without the right answer to its challenge', async () => {
  await refused(judge(appHello({ proof: undefined })), 'proof');
  await refused(judge(appHello({ proof: '0'.repeat(64) })), 'proof');
  await refused(
    judge(appHello({ proof: proof({ nonce: randomBytes(32) }) })),
    'proof',
  );
  await refused(
    judge(appHello({ proof: proof({ connection: 'conn2' }) })),
    'proof',
  );
  // A secret that can't be read lets nothing through.
  await assert.rejects(
    judge(appHello(), 'own', {
      appSecret: async () => {
        throw new Error('Keychain locked');
      },
    }),
    (error) => !(error instanceof HandshakeRefused),
  );
});

test('the app is refused from any program but Offlane’s own', async () => {
  await refused(judge(appHello(), 'bridge'), 'peer');
  await refused(judge(appHello(), 'unknown'), 'peer');
});

test('the app never sends a key, and never needs one', async () => {
  await refused(judge(appHello({ key: KEY })), 'bad-hello');
});

test('unknown kinds are refused', async () => {
  for (const client of ['browser', 'grant', 'Launcher', 'launcher ', 'APP']) {
    await refused(judge(appHello({ client })), 'unknown-client');
  }
});

const launcherHello = (over: Record<string, unknown> = {}) =>
  appHello({
    client: 'launcher',
    version: '0.4.0',
    proof: launcherProof(),
    ...over,
  });

test('Offlane’s launcher, with the right proof, holds exactly the launcher and the tool list', async () => {
  const admitted = await judge(launcherHello(), 'launcher');
  assert.deepEqual(admitted.principal, { kind: 'launcher' });
  assert.deepEqual(admitted.welcome.principal, {
    kind: 'launcher',
    name: 'Offlane Launcher',
  });
  assert.deepEqual(admitted.welcome.scopes, ['catalog.read', 'launcher']);
  assert.deepEqual([...admitted.scopes].sort(), ['catalog.read', 'launcher']);
  for (const scope of [
    'tools.run',
    'jobs.own',
    'jobs.all',
    'files.tokens',
    'files.granted',
    'downloads',
    'history',
    'settings',
    'toolkits',
    'storage',
    'pdf.docs',
    'signatures',
    'grants.manage',
    'core.control',
  ] as const) {
    assert.ok(!admitted.scopes.has(scope), scope);
  }
});

test('the launcher is refused from any program but Offlane’s launcher', async () => {
  // The app's own binary, the bridge, or anything the check couldn't place.
  for (const code of ['own', 'bridge', 'unknown'] as const) {
    await refused(judge(launcherHello(), code), 'peer');
  }
  // And the launcher can't claim to be the app, or an AI app.
  await refused(judge(appHello(), 'launcher'), 'peer');
  await refused(judge(bridgeHello(), 'launcher'), 'peer');
});

test('the launcher is held to its own challenge in a packaged core', async () => {
  // A program that connects and then becomes the launcher passes the
  // signature check; only the answer to the challenge tells it apart.
  await refused(
    judge(launcherHello({ proof: undefined }), 'launcher'),
    'proof',
  );
  await refused(
    judge(launcherHello({ proof: '0'.repeat(64) }), 'launcher'),
    'proof',
  );
  await refused(
    judge(
      launcherHello({ proof: launcherProof({ connection: 'conn2' }) }),
      'launcher',
    ),
    'proof',
  );
  await refused(
    judge(
      launcherHello({ proof: launcherProof({ nonce: randomBytes(32) }) }),
      'launcher',
    ),
    'proof',
  );
  // It never sends a key, and a packaged core never takes the development
  // secret from it.
  await refused(judge(launcherHello({ key: KEY }), 'launcher'), 'bad-hello');
  await refused(
    judge(launcherHello({ dev: devSecret.toString('hex') }), 'launcher'),
    'dev-secret',
  );
  // A development build of it can't talk to an installed core.
  await refused(
    judge(launcherHello({ build: 'development' }), 'launcher'),
    'build',
  );
});

test('the app’s secret never passes as the launcher’s, nor the launcher’s as the app’s', async () => {
  // A launcher that was taken over can't pass as the app with what it
  // reads, and the app's secret, which only the app can read, isn't the
  // launcher's either.
  await refused(judge(launcherHello({ proof: proof() }), 'launcher'), 'proof');
  await refused(judge(appHello({ proof: launcherProof() })), 'proof');
  // Even were the two one program, each kind is held to its own secret.
  let launcherAsked = 0;
  let appAsked = 0;
  const counting: Partial<HandshakeEnv> = {
    appSecret: async () => {
      appAsked += 1;
      return secret;
    },
    launcherSecret: async () => {
      launcherAsked += 1;
      return launcherSecret;
    },
  };
  await judge(appHello(), 'own', counting);
  assert.deepEqual([appAsked, launcherAsked], [1, 0]);
  await judge(launcherHello(), 'launcher', counting);
  assert.deepEqual([appAsked, launcherAsked], [1, 1]);
});

test('a packaged core with no launcher’s secret turns the launcher away', async () => {
  // Where the Keychain item can't be reached, no answer is enough: not the
  // app's, not one made with nothing.
  for (const proofOf of [launcherProof(), proof()]) {
    await refused(
      judge(launcherHello({ proof: proofOf }), 'launcher', {
        launcherSecret: undefined,
      }),
      'proof',
    );
  }
  // A secret of the wrong length counts as none.
  const short = randomBytes(16);
  await refused(
    judge(
      launcherHello({
        proof: proofFor(short, nonce, connection).toString('hex'),
      }),
      'launcher',
      { launcherSecret: async () => short },
    ),
    'proof',
  );
  // A Keychain that can't be read lets nothing through.
  await assert.rejects(
    judge(launcherHello(), 'launcher', {
      launcherSecret: async () => {
        throw new Error('Keychain locked');
      },
    }),
    (error) => !(error instanceof HandshakeRefused),
  );
  // The app is let in all the same.
  const admitted = await judge(appHello(), 'own', {
    launcherSecret: undefined,
  });
  assert.deepEqual(admitted.principal, { kind: 'app' });
});

test('a development launcher is let in by the development secret alone', async () => {
  // A development core never asks for the launcher's own secret: it is a
  // packaged core's alone, and asking would reach for the Keychain.
  const development: Partial<HandshakeEnv> = {
    packaged: false,
    launcherSecret: () => assert.fail('the launcher’s secret was asked for'),
  };
  const devLauncher = (over: Record<string, unknown> = {}) =>
    launcherHello({
      build: 'development',
      proof: undefined,
      dev: devSecret.toString('hex'),
      ...over,
    });
  const admitted = await judge(devLauncher(), 'unknown', development);
  assert.deepEqual(admitted.principal, { kind: 'launcher' });
  assert.deepEqual(admitted.welcome.scopes, ['catalog.read', 'launcher']);

  await refused(
    judge(devLauncher({ dev: undefined }), 'unknown', development),
    'dev-secret',
  );
  await refused(
    judge(
      devLauncher({ dev: randomBytes(32).toString('hex') }),
      'unknown',
      development,
    ),
    'dev-secret',
  );
  // A core with no secret lets no development client in.
  await refused(
    judge(devLauncher(), 'unknown', { ...development, devSecret: () => null }),
    'dev-secret',
  );
  // A peer the check did place must still be the launcher.
  await refused(judge(devLauncher(), 'bridge', development), 'peer');
  await refused(judge(devLauncher(), 'own', development), 'peer');
  // An installed launcher can't talk to a development core.
  await refused(
    judge(devLauncher({ build: 'packaged' }), 'unknown', development),
    'build',
  );
});

test('the development secret may be given in the environment, as 64 hex digits', () => {
  assert.equal(DEV_SECRET_ENV, 'OFFLANE_DEV_SECRET');
  const hex = devSecret.toString('hex');
  assert.deepEqual(devSecretFrom({ [DEV_SECRET_ENV]: hex }), devSecret);
  assert.deepEqual(
    devSecretFrom({ [DEV_SECRET_ENV]: ` ${hex.toUpperCase()}\n` }),
    devSecret,
  );
  assert.equal(devSecretFrom({}), null);
  assert.equal(devSecretFrom({ [DEV_SECRET_ENV]: '' }), null);
  for (const bad of [
    'secret',
    hex.slice(2),
    `${hex}00`,
    `${hex.slice(1)}g`,
    '0x' + hex.slice(2),
  ]) {
    assert.throws(
      () => devSecretFrom({ [DEV_SECRET_ENV]: bad }),
      (error: Error) =>
        error.message === 'OFFLANE_DEV_SECRET must be 64 hex digits.' &&
        !error.message.includes(bad),
      bad,
    );
  }
});

test('versions with nothing in common are refused', async () => {
  await refused(judge(appHello({ protocol: [2, 3] })), 'protocol');
});

test('a bridge with a valid key becomes its grant, and holds no more than a grant may', async () => {
  const admitted = await judge(bridgeHello(), 'bridge', {
    grants: () => ({
      ...grant,
      scopes: [
        'catalog.read',
        'history',
        'settings',
        'launcher',
        'files.tokens',
        'grants.manage',
        'core.control',
        'toolkits',
        'storage',
        'made.up',
      ],
    }),
  });
  assert.deepEqual(admitted.principal, {
    kind: 'grant',
    grant: 'g1',
    name: 'Claude',
  });
  assert.deepEqual(admitted.welcome.principal, {
    kind: 'grant',
    grant: 'g1',
    name: 'Claude',
  });
  assert.deepEqual(admitted.welcome.scopes, ['catalog.read']);
});

test('a key is needed, must be known, and must not be revoked or expired', async () => {
  await refused(judge(bridgeHello({ key: undefined }), 'bridge'), 'key');
  await refused(judge(bridgeHello({ key: 'olk_other' }), 'bridge'), 'key');
  const now = Date.parse('2026-12-03T12:00:00Z');
  await refused(
    judge(bridgeHello(), 'bridge', {
      grants: () => ({ ...grant, revokedAt: '2026-12-01T00:00:00Z' }),
    }),
    'key',
  );
  await refused(
    judge(bridgeHello(), 'bridge', {
      now: () => now,
      grants: () => ({ ...grant, expiresAt: '2026-12-02T00:00:00Z' }),
    }),
    'key',
  );
  await refused(
    judge(bridgeHello(), 'bridge', {
      grants: () => ({ ...grant, expiresAt: 'whenever' }),
    }),
    'key',
  );
  const later = await judge(bridgeHello(), 'bridge', {
    now: () => now,
    grants: () => ({ ...grant, expiresAt: '2026-12-31T00:00:00Z' }),
  });
  assert.equal(later.principal.kind, 'grant');
  // Whatever the lookup gives back is checked too.
  for (const found of [
    { name: 'x', scopes: [] },
    { id: '', name: 'x', scopes: [] },
    { id: 'g', name: 'x' },
    'g1',
  ]) {
    await refused(
      judge(bridgeHello(), 'bridge', { grants: () => found as FoundGrant }),
      'key',
    );
  }
});

test('a bridge is refused as anything but a grant, and from any other program', async () => {
  await refused(judge(bridgeHello(), 'own'), 'peer');
  await refused(judge(bridgeHello(), 'unknown'), 'peer');
  await refused(
    judge(appHello({ proof: undefined, key: KEY }), 'bridge'),
    'peer',
  );
});

test('a packaged core never takes the development secret or a development client', async () => {
  let asked = 0;
  const counting = {
    devSecret: () => {
      asked += 1;
      return devSecret;
    },
  };
  await refused(
    judge(appHello({ dev: devSecret.toString('hex') }), 'own', counting),
    'dev-secret',
  );
  await refused(
    judge(
      appHello({ build: 'development', dev: devSecret.toString('hex') }),
      'own',
      counting,
    ),
    'build',
  );
  await refused(
    judge(bridgeHello({ dev: devSecret.toString('hex') }), 'bridge', counting),
    'dev-secret',
  );
  assert.equal(asked, 0, 'the packaged core never read it');
});

test('a development core takes only development clients with its secret', async () => {
  const dev = { packaged: false };
  const devHello = (over: Record<string, unknown> = {}) =>
    appHello({
      build: 'development',
      proof: undefined,
      dev: devSecret.toString('hex'),
      ...over,
    });
  let asked = 0;
  const admitted = await judge(devHello(), 'unknown', {
    ...dev,
    appSecret: async () => {
      asked += 1;
      return secret;
    },
  });
  assert.equal(admitted.principal.kind, 'app');
  assert.equal(asked, 0, "a development core never reads the app's secret");

  await refused(
    judge(devHello({ dev: undefined }), 'unknown', dev),
    'dev-secret',
  );
  await refused(
    judge(devHello({ dev: randomBytes(32).toString('hex') }), 'unknown', dev),
    'dev-secret',
  );
  await refused(
    judge(devHello(), 'unknown', { ...dev, devSecret: () => null }),
    'dev-secret',
  );
  await refused(
    judge(devHello({ build: 'packaged' }), 'unknown', dev),
    'build',
  );
  // A peer the check did place must still be the right program.
  await refused(judge(devHello(), 'bridge', dev), 'peer');

  const grantAdmitted = await judge(
    bridgeHello({ build: 'development', dev: devSecret.toString('hex') }),
    'unknown',
    dev,
  );
  assert.equal(grantAdmitted.principal.kind, 'grant');
  await refused(
    judge(
      bridgeHello({
        build: 'development',
        dev: devSecret.toString('hex'),
        key: 'olk_other',
      }),
      'unknown',
      dev,
    ),
    'key',
  );
});

test('no refusal’s words hold the key, the proof or a secret', async () => {
  const secrets = [
    KEY,
    proof(),
    launcherProof(),
    secret.toString('hex'),
    launcherSecret.toString('hex'),
    devSecret.toString('hex'),
    secret.toString('base64'),
  ];
  const attempts = [
    judge(bridgeHello({ key: KEY }), 'own'),
    judge(appHello({ proof: proof({ connection: 'x' }) })),
    judge(launcherHello({ proof: proof() }), 'launcher'),
    judge(appHello({ dev: devSecret.toString('hex') })),
    judge(bridgeHello(), 'bridge', { grants: () => null }),
  ];
  for (const attempt of attempts) {
    const error = await attempt.then(
      () => assert.fail('should be refused'),
      (caught: unknown) => caught as Error,
    );
    for (const value of secrets) assert.ok(!error.message.includes(value));
  }
});

/** A sealer that marks what it seals, so a test can tell sealed from plain. */
const sealer = (over: Partial<Sealer> = {}): Sealer & { opened: number } => {
  const fake = {
    opened: 0,
    encrypt: async (text: string) => Buffer.from(`sealed:${text}`, 'utf8'),
    decrypt: async (data: Buffer) => {
      fake.opened += 1;
      const text = data.toString('utf8');
      if (!text.startsWith('sealed:')) throw new Error('not ours');
      return text.slice('sealed:'.length);
    },
    ...over,
  };
  return fake;
};

test('the app’s secret is made once, sealed, and kept private', async () => {
  const file = path.join(root, 'made', 'core', 'app-secret');
  const store = appSecretStore(file, sealer());
  const first = await store();
  assert.equal(first.length, 32);
  assert.deepEqual(await store(), first, 'the same secret each time');

  const stat = await lstat(file);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal((await lstat(path.dirname(file))).mode & 0o777, 0o700);
  const onDisk = await readFile(file, 'utf8');
  assert.equal(onDisk, `sealed:${Buffer.from(first).toString('base64')}`);
  assert.ok(!onDisk.includes(Buffer.from(first).toString('hex')));
  // Nothing half-written is left beside it.
  assert.deepEqual(await readdir(path.dirname(file)), ['app-secret']);

  // Another core, later, opens the same secret.
  const again = appSecretStore(file, sealer());
  assert.deepEqual(await again(), first);
});

test('a secret that can’t be opened is made again', async () => {
  const file = path.join(root, 'garbled', 'app-secret');
  const lines: string[] = [];
  await appSecretStore(file, sealer())();
  await writeFile(file, 'not sealed by us');
  // And something half-written by a core that was stopped while making one.
  await writeFile(path.join(path.dirname(file), '.app-secret-0a1b2c'), 'x');
  const store = appSecretStore(file, sealer(), (line) => lines.push(line));
  const made = await store();
  assert.equal(made.length, 32);
  assert.equal(lines.length, 1);
  assert.deepEqual(await appSecretStore(file, sealer())(), made);
  assert.deepEqual(await readdir(path.dirname(file)), ['app-secret']);

  // Opened, but not 32 bytes: made again as well.
  await writeFile(file, `sealed:${randomBytes(8).toString('base64')}`);
  assert.equal((await appSecretStore(file, sealer())()).length, 32);
});

test('a Keychain that can’t seal makes no secret, and is asked again later', async () => {
  const file = path.join(root, 'locked', 'app-secret');
  let fail = true;
  const store = appSecretStore(
    file,
    sealer({
      encrypt: async (text) => {
        if (fail) throw new Error('not available');
        return Buffer.from(`sealed:${text}`, 'utf8');
      },
    }),
  );
  await assert.rejects(store());
  await assert.rejects(lstat(file), { code: 'ENOENT' });
  fail = false;
  assert.equal((await store()).length, 32);
});

test('the log says why a secret couldn’t be opened: a code or a name, never more', async () => {
  const file = path.join(root, 'why', 'app-secret');
  const first = await appSecretStore(file, sealer())();
  const sealed = await readFile(file, 'utf8');
  const tried = async (thrown: unknown): Promise<string> => {
    const lines: string[] = [];
    const store = appSecretStore(
      file,
      sealer({
        decrypt: async () => {
          throw thrown;
        },
      }),
      (line) => lines.push(line),
    );
    assert.equal((await store()).length, 32);
    assert.equal(lines.length, 1);
    return lines[0];
  };
  const words = `couldn't open ${file}: ${sealed}`;

  // The Keychain's own status, as its native part gives it.
  assert.equal(
    await tried(Object.assign(new Error(words), { code: -25293 })),
    "The app's secret couldn't be opened (code -25293), so a new one is made.",
  );
  // A code as Node gives one.
  assert.equal(
    await tried(Object.assign(new Error(words), { code: 'EACCES' })),
    "The app's secret couldn't be opened (code EACCES), so a new one is made.",
  );
  // No code, but a name of its own.
  assert.equal(
    await tried(new TypeError(words)),
    "The app's secret couldn't be opened (TypeError), so a new one is made.",
  );
  // No code and nothing in its name: the line as it always was.
  assert.equal(
    await tried(new Error(words)),
    "The app's secret couldn't be opened, so a new one is made.",
  );
  // A code that could be something secret is never written down.
  const hex = Buffer.from(first).toString('hex');
  for (const code of [hex, hex.slice(0, 32), file, 'a b', 1.5, {}, sealed]) {
    assert.equal(
      await tried(Object.assign(new Error(words), { code, name: file })),
      "The app's secret couldn't be opened, so a new one is made.",
    );
  }
  // Not an error at all.
  assert.equal(
    await tried(words),
    "The app's secret couldn't be opened, so a new one is made.",
  );

  // Opened, but not 32 bytes: said without anything of what was read.
  await writeFile(file, `sealed:${randomBytes(8).toString('base64')}`);
  const lines: string[] = [];
  await appSecretStore(file, sealer(), (line) => lines.push(line))();
  assert.deepEqual(lines, [
    "The app's secret couldn't be opened (wrong size), so a new one is made.",
  ]);
});

const shortcutsSecret = randomBytes(32);

/** The extension for Shortcuts' hello, with the answer made with its own
 *  secret. */
const shortcutsHello = (over: Record<string, unknown> = {}) =>
  appHello({
    client: 'shortcuts',
    version: '1.0.0',
    proof: proof({ secret: shortcutsSecret }),
    ...over,
  });

const withShortcuts: Partial<HandshakeEnv> = {
  shortcutsSecret: async () => shortcutsSecret,
};

test('Offlane’s extension for Shortcuts, with its own proof, holds its actions and the tool list alone', async () => {
  const admitted = await judge(shortcutsHello(), 'shortcuts', withShortcuts);
  assert.deepEqual(admitted.principal, { kind: 'shortcuts' });
  assert.deepEqual(admitted.welcome.principal, {
    kind: 'shortcuts',
    name: 'Offlane for Shortcuts',
  });
  assert.deepEqual(admitted.welcome.scopes, ['catalog.read', 'shortcuts']);
  for (const scope of [
    'launcher',
    'tools.run',
    'jobs.all',
    'files.tokens',
    'files.granted',
    'history',
    'settings',
    'grants.manage',
    'core.control',
  ] as const) {
    assert.ok(!admitted.scopes.has(scope), scope);
  }
});

test('the extension for Shortcuts is refused from any other program, and with any other secret', async () => {
  for (const code of ['own', 'bridge', 'launcher', 'unknown'] as const) {
    await refused(judge(shortcutsHello(), code, withShortcuts), 'peer');
  }
  // Its program can become nothing else.
  await refused(judge(appHello(), 'shortcuts', withShortcuts), 'peer');
  await refused(judge(launcherHello(), 'shortcuts', withShortcuts), 'peer');
  await refused(judge(bridgeHello(), 'shortcuts', withShortcuts), 'peer');
  // Neither the app's secret nor the launcher's passes as its own, nor its
  // own as theirs.
  for (const other of [proof(), launcherProof(), undefined, '0'.repeat(64)]) {
    await refused(
      judge(shortcutsHello({ proof: other }), 'shortcuts', withShortcuts),
      'proof',
    );
  }
  const its = proof({ secret: shortcutsSecret });
  await refused(judge(appHello({ proof: its }), 'own', withShortcuts), 'proof');
  await refused(
    judge(launcherHello({ proof: its }), 'launcher', withShortcuts),
    'proof',
  );
  // Without its secret (the Keychain item couldn't be reached) it is
  // turned away; it never sends a key.
  await refused(judge(shortcutsHello(), 'shortcuts'), 'proof');
  await refused(
    judge(shortcutsHello({ key: KEY }), 'shortcuts', withShortcuts),
    'bad-hello',
  );
});
