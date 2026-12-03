// SPDX-License-Identifier: GPL-3.0-or-later
// The client library against a real core server on a real Unix socket: the
// handshake and calls, events, cancelling, the core going away mid-call and
// coming back (calls fail at once, then hello and subscriptions are sent
// again), and a server that fails the client's check of it, which is never
// told anything. The peer check, the app's secret and the key lookup are
// fakes; the server, sessions, frames, method table and router are real.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

import { build } from 'esbuild';

import { ErrorCode } from '../shared/core/wire';
import { bundleOptions, ENTRIES } from '../scripts/build';
import { Registry } from '../src/api/registry';
import {
  type Challenge,
  type ClientState,
  connect,
  type ConnectOptions,
  CoreCallError,
  type CoreClient,
  CoreConnectError,
  type CoreEvent,
  type HelloSource,
} from '../src/client/client';
import {
  Backoff,
  backoffDelay,
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
} from '../src/client/reconnect';
import { EventRouter } from '../src/transport/events';
import { encodeFrame, encodeMessage } from '../src/transport/frames';
import { proofFor, type FoundGrant } from '../src/transport/handshake';
import { Limits } from '../src/transport/limits';
import type { PeerCode } from '../src/transport/peer';
import { listen, type CoreServer } from '../src/transport/server';
import { Sessions } from '../src/transport/session';

const uid = process.getuid?.() ?? 0;
let root = '';
let count = 0;
const cleanups: (() => unknown)[] = [];

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'olc-cli-')));
});
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(root, { recursive: true, force: true });
});

const appSecret = randomBytes(32);
const KEY = 'olk_client_test_key';
const TOOLKITS = 'toolkits:changed';

/** A core: its server, its event router and what its methods saw. */
type Core = {
  server: CoreServer;
  router: EventRouter;
  aborted: number[];
  hellos: number;
  /** Lets every `test.wait` still waiting answer. */
  release: () => void;
};

type CoreOptions = {
  peer?: PeerCode;
  grants?: Record<string, FoundGrant>;
};

const startCore = async (file: string, over: CoreOptions = {}) => {
  const registry = new Registry({ hidden: [root] });
  const waiting = new Set<() => void>();
  const core: Partial<Core> & { aborted: number[]; hellos: number } = {
    aborted: [],
    hellos: 0,
    release: () => {
      for (const go of waiting) go();
      waiting.clear();
    },
  };
  registry.add({
    name: 'test.echo',
    scope: 'catalog.read',
    params: (raw) => raw,
    run: (_ctx, params) => ({ echo: params }),
  });
  registry.add({
    name: 'test.wait',
    scope: 'catalog.read',
    params: (raw) => (raw as { id: number }).id,
    run: (ctx, id) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          core.aborted.push(id);
          resolve({ cancelled: true });
        });
        waiting.add(() => resolve({ cancelled: false }));
      }),
  });
  registry.add({
    name: 'test.picture',
    scope: 'catalog.read',
    params: (raw) => (raw as { size: number }).size,
    run: (ctx, size) => {
      ctx.binary?.(Buffer.alloc(size, 7));
      return { binary: true, size };
    },
  });
  registry.add({
    name: 'history.list',
    scope: 'history',
    params: () => null,
    run: () => [],
  });
  const router = new EventRouter();
  const grants = over.grants ?? {
    [KEY]: { id: 'g1', name: 'Claude', scopes: ['catalog.read'] },
  };
  const sessions = new Sessions({
    call: (name, ctx, params) => {
      return registry.call(name, ctx, params);
    },
    handshake: {
      packaged: true,
      version: '1.2.0',
      appSecret: async () => appSecret,
      grants: (key) => {
        core.hellos += 1;
        return grants[key] ?? null;
      },
    },
    forgetConnection: () => {},
    events: router.attach,
    limits: new Limits({ maxFailedHellos: 1_000 }),
  });
  const server = await listen(file, {
    uid,
    packaged: true,
    verifyPeer: () => ({ uid, pid: 4321, code: over.peer ?? 'own' }),
    onConnection: sessions.serve,
    onLost: () => {},
  });
  core.server = server;
  core.router = router;
  cleanups.push(() => server.close());
  return core as Core;
};

const newFile = async () => {
  const base = path.join(root, `c${(count += 1)}`);
  await mkdir(base);
  return path.join(base, 'run', 'core.sock');
};

/** The app's hello: a proof made for each connection's own challenge. */
const appHello: HelloSource = (challenge: Challenge) => ({
  client: 'app',
  version: '2.0.0',
  build: 'packaged',
  proof: proofFor(
    appSecret,
    Buffer.from(challenge.nonce, 'hex'),
    challenge.connection,
  ).toString('hex'),
});

const bridgeHello = (key = KEY): HelloSource => ({
  client: 'mcp',
  version: '1.0.0',
  build: 'packaged',
  key,
});

const options = (over: Partial<ConnectOptions> = {}): ConnectOptions => ({
  verifyServer: () => true,
  backoff: { minMs: 20, maxMs: 80 },
  ...over,
});

const open = async (
  file: string,
  hello: HelloSource = appHello,
  over: Partial<ConnectOptions> = {},
) => {
  const client = await connect(file, hello, options(over));
  cleanups.push(() => client.close());
  return client;
};

const until = async (what: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const states = (client: CoreClient) => {
  const seen: ClientState[] = [];
  client.on('state', (state) => seen.push(state));
  return seen;
};

const events = (client: CoreClient) => {
  const seen: CoreEvent[] = [];
  client.on('event', (event) => seen.push(event));
  return seen;
};

const callError = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CoreCallError, String(error));
    return error;
  }
  throw new Error('The call did not fail.');
};

const connectError = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CoreConnectError, String(error));
    return error;
  }
  throw new Error('The connection did not fail.');
};

// ---------------------------------------------------------------------------
// Waits between tries.

test('waits start short, double, never pass the longest, and vary', () => {
  assert.equal(backoffDelay(0, 0.5), RECONNECT_MIN_MS);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    for (const random of [0, 0.3, 0.999, 1]) {
      const wait = backoffDelay(attempt, random);
      assert.ok(wait >= RECONNECT_MIN_MS && wait <= RECONNECT_MAX_MS);
    }
  }
  assert.equal(backoffDelay(3, 1), 800);
  assert.equal(backoffDelay(3, 0), 400);
  assert.equal(backoffDelay(50, 1), RECONNECT_MAX_MS);
  assert.equal(backoffDelay(50, 0), RECONNECT_MAX_MS / 2);
  // Nonsense in gives a wait in bounds, never NaN.
  for (const [attempt, random] of [
    [Number.NaN, 0.5],
    [-4, 0.5],
    [2, Number.NaN],
    [Infinity, 7],
  ]) {
    const wait = backoffDelay(attempt, random);
    assert.ok(wait >= RECONNECT_MIN_MS && wait <= RECONNECT_MAX_MS, `${wait}`);
  }
});

test('reaching the core again starts the waits from the shortest', () => {
  const backoff = new Backoff({}, () => 1);
  assert.deepEqual(
    Array.from({ length: 7 }, () => backoff.next()),
    [100, 200, 400, 800, 1600, 2000, 2000],
  );
  backoff.reset();
  assert.equal(backoff.next(), 100);
});

// ---------------------------------------------------------------------------
// Talking to the core.

test('the app is let in with a proof for its challenge, and calls', async () => {
  const file = await newFile();
  await startCore(file);
  const client = await open(file);
  assert.equal(client.state, 'connected');
  assert.equal(client.welcome?.principal.kind, 'app');
  assert.equal(client.welcome?.core, '1.2.0');
  assert.ok(client.scopes.includes('launcher'));
  assert.deepEqual(await client.call('test.echo', { a: 1 }), {
    echo: { a: 1 },
  });
});

test('a binary answer comes with its bytes', async () => {
  const file = await newFile();
  await startCore(file);
  const client = await open(file);
  const answer = await client.call(
    'test.picture',
    { size: 1000 },
    { binary: true },
  );
  assert.deepEqual(answer.result, { binary: true, size: 1000 });
  assert.equal(answer.bytes?.length, 1000);
  assert.equal(answer.bytes?.[999], 7);
  // Asked for without its bytes, the result alone, and the connection
  // stays in step for the next call.
  assert.deepEqual(await client.call('test.picture', { size: 3 }), {
    binary: true,
    size: 3,
  });
  assert.deepEqual(await client.call('test.echo', [1]), { echo: [1] });
});

test("the core's own refusal reaches the caller with its code", async () => {
  const file = await newFile();
  await startCore(file, { peer: 'bridge' });
  const client = await open(file, bridgeHello());
  assert.equal(client.welcome?.principal.kind, 'grant');
  const error = await callError(client.call('history.list'));
  assert.equal(error.reason, 'core');
  assert.equal(error.code, ErrorCode.forbidden);
  assert.deepEqual(error.toCoreError().code, ErrorCode.forbidden);
  const missing = await callError(client.call('no.suchMethod'));
  assert.equal(missing.code, ErrorCode.noMethod);
  // A call that can't be written is never sent.
  const bad = await callError(client.call('Not A Method'));
  assert.equal(bad.reason, 'invalid');
  assert.deepEqual(await client.call('test.echo', {}), { echo: {} });
});

test('a key the core refuses fails the connection with its words', async () => {
  const file = await newFile();
  await startCore(file, { peer: 'bridge' });
  const error = await connectError(
    connect(file, bridgeHello('olk_wrong'), options()),
  );
  assert.equal(error.fault, 'refused');
  assert.equal(error.error?.code, ErrorCode.unauthenticated);
  assert.match(error.message, /access key/);
});

test('nothing at the socket fails at once', async () => {
  const file = await newFile();
  const error = await connectError(connect(file, appHello, options()));
  assert.equal(error.fault, 'unreachable');
  assert.doesNotMatch(error.message, /\//, 'no path in the words');
});

test('a cancelled call stops in the core, and fails at once here', async () => {
  const file = await newFile();
  const core = await startCore(file);
  const client = await open(file);
  const controller = new AbortController();
  const call = client.call(
    'test.wait',
    { id: 9 },
    { signal: controller.signal },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  const error = await callError(call);
  assert.equal(error.reason, 'cancelled');
  await until(() => core.aborted.includes(9));
  const already = await callError(
    client.call('test.echo', {}, { signal: AbortSignal.abort() }),
  );
  assert.equal(already.reason, 'cancelled');
  assert.deepEqual(await client.call('test.echo', [2]), { echo: [2] });
});

test('events followed arrive, and stop once no longer followed', async () => {
  const file = await newFile();
  const core = await startCore(file);
  const client = await open(file);
  const seen = events(client);
  assert.deepEqual(await client.subscribe([TOOLKITS]), [TOOLKITS]);
  core.router.publish({ topic: TOOLKITS, data: { n: 1 } });
  await until(() => seen.length === 1);
  assert.deepEqual(seen[0], { topic: TOOLKITS, data: { n: 1 } });
  assert.deepEqual(await client.unsubscribe([TOOLKITS]), []);
  core.router.publish({ topic: TOOLKITS, data: { n: 2 } });
  assert.deepEqual(await client.call('test.echo', [0]), { echo: [0] });
  assert.equal(seen.length, 1);
});

test('a topic the client may not follow is refused, and not kept', async () => {
  const file = await newFile();
  await startCore(file, { peer: 'bridge' });
  const client = await open(file, bridgeHello());
  const error = await callError(
    client.subscribe(['sessions:changed', TOOLKITS]),
  );
  assert.equal(error.code, ErrorCode.forbidden);
  assert.deepEqual(client.topics, []);
});

test('a listener that throws harms neither the client nor other listeners', async () => {
  const file = await newFile();
  const core = await startCore(file);
  const client = await open(file);
  client.on('event', () => {
    throw new Error('listener');
  });
  const seen = events(client);
  await client.subscribe([TOOLKITS]);
  core.router.publish({ topic: TOOLKITS, data: 1 });
  await until(() => seen.length === 1);
  assert.deepEqual(await client.call('test.echo', [3]), { echo: [3] });
});

// ---------------------------------------------------------------------------
// The core going away and coming back.

test('the core restarting mid-call: the call fails at once, then all comes back', async () => {
  const file = await newFile();
  let core = await startCore(file);
  const client = await open(file);
  const seen = states(client);
  const heard = events(client);
  await client.subscribe([TOOLKITS]);
  const first = client.welcome?.connection;

  // Its failure is listened for at once, as it may fail before the server
  // has finished closing.
  const failed = callError(client.call('test.wait', { id: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const stopped = Date.now();
  await core.server.close();
  const error = await failed;
  assert.equal(error.reason, 'restarted');
  assert.match(error.message, /restarted/);
  assert.ok(Date.now() - stopped < 1_000, 'failed at once, not on a timer');

  await until(() => client.state === 'reconnecting');
  // Nothing is sent while away; a new call says so at once.
  const away = await callError(client.call('test.echo', [1]));
  assert.equal(away.reason, 'unavailable');

  core = await startCore(file);
  await until(() => client.state === 'connected');
  assert.deepEqual(seen, ['reconnecting', 'connected']);
  // A new connection, so a new challenge, and the proof answered it.
  assert.notEqual(client.welcome?.connection, first);
  assert.deepEqual(await client.call('test.echo', [5]), { echo: [5] });
  // What it followed before, it follows again without asking.
  assert.deepEqual(client.topics, [TOOLKITS]);
  core.router.publish({ topic: TOOLKITS, data: 'back' });
  await until(() => heard.length === 1);
  assert.deepEqual(heard[0], { topic: TOOLKITS, data: 'back' });
});

test('topics asked for while away are followed once back', async () => {
  const file = await newFile();
  let core = await startCore(file);
  const client = await open(file);
  const heard = events(client);
  await core.server.close();
  await until(() => client.state === 'reconnecting');
  assert.deepEqual(await client.subscribe([TOOLKITS]), [TOOLKITS]);
  core = await startCore(file);
  await until(() => client.state === 'connected');
  core.router.publish({ topic: TOOLKITS, data: 'x' });
  await until(() => heard.length === 1);
});

test('tries again for as long as the core is away', async () => {
  const file = await newFile();
  const core = await startCore(file);
  const client = await open(file);
  await core.server.close();
  // Several tries find nothing; the client keeps going.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(client.state, 'reconnecting');
  await startCore(file);
  await until(() => client.state === 'connected');
});

test('turned away on coming back (a revoked key), the client is gone', async () => {
  const file = await newFile();
  const core = await startCore(file, { peer: 'bridge' });
  const client = await open(file, bridgeHello());
  let why: CoreConnectError | undefined;
  client.on('state', (state, error) => {
    if (state === 'gone') why = error;
  });
  await core.server.close();
  const after = await startCore(file, { peer: 'bridge', grants: {} });
  await until(() => client.state === 'gone');
  assert.equal(why?.fault, 'refused');
  // Not tried again and again: once turned away, it stops.
  const hellos = after.hellos;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(after.hellos, hellos);
  assert.equal((await callError(client.call('test.echo'))).reason, 'closed');
});

test('closing the client fails its calls and never tries again', async () => {
  const file = await newFile();
  const core = await startCore(file);
  const client = await open(file);
  const seen = states(client);
  const call = client.call('test.wait', { id: 4 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  client.close();
  assert.equal((await callError(call)).reason, 'closed');
  assert.deepEqual(seen, ['gone']);
  // The call under way is stopped in the core, as for any closed connection.
  await until(() => core.aborted.includes(4));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(core.server.connections, 0);
  await assert.rejects(client.subscribe([TOOLKITS]), CoreCallError);
});

test('with reconnecting turned off, losing the core is the end', async () => {
  const file = await newFile();
  const core = await startCore(file);
  const client = await open(file, appHello, { reconnect: false });
  await core.server.close();
  await until(() => client.state === 'gone');
});

// ---------------------------------------------------------------------------
// A server that isn't the core.

/** A listener at `file` that records every byte it is sent, and greets each
 *  connection with `greeting` (a real challenge unless told otherwise). */
const impostor = async (file: string, greeting?: Buffer) => {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const received: Buffer[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('data', (chunk: Buffer) => received.push(chunk));
    socket.on('error', () => {});
    socket.write(
      greeting ??
        encodeMessage({
          jsonrpc: '2.0',
          method: 'challenge',
          params: { nonce: 'ab'.repeat(32), connection: 'imp' },
        }),
    );
  });
  await new Promise<void>((resolve) => server.listen(file, resolve));
  const close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
  cleanups.push(close);
  return { received, close };
};

test('a server failing the check is never sent hello, or a key', async () => {
  const file = await newFile();
  const fake = await impostor(file);
  const checked: Socket[] = [];
  let asked = 0;
  const error = await connectError(
    connect(
      file,
      () => {
        asked += 1;
        return { client: 'mcp', version: '1', build: 'packaged', key: KEY };
      },
      options({
        verifyServer: (socket) => {
          checked.push(socket);
          return false;
        },
      }),
    ),
  );
  assert.equal(error.fault, 'not-core');
  assert.equal(checked.length, 1);
  assert.equal(asked, 0, 'hello was never even made');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(Buffer.concat(fake.received).length, 0);
});

test('a check that throws or never answers counts as failed', async () => {
  const file = await newFile();
  const fake = await impostor(file);
  for (const verifyServer of [
    () => {
      throw new Error('no');
    },
    () => Promise.reject(new Error('no')),
    () => new Promise<boolean>(() => {}),
    () => 'yes' as unknown as boolean,
  ]) {
    const error = await connectError(
      connect(file, appHello, options({ verifyServer, verifyWithinMs: 50 })),
    );
    assert.equal(error.fault, 'not-core');
  }
  assert.equal(Buffer.concat(fake.received).length, 0);
});

test('after losing the core, a squatter failing the check hears nothing', async () => {
  const file = await newFile();
  const core = await startCore(file);
  let trusted = true;
  const client = await open(file, appHello, {
    verifyServer: () => trusted,
  });
  trusted = false;
  await core.server.close();
  const fake = await impostor(file);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(client.state, 'reconnecting');
  assert.equal(Buffer.concat(fake.received).length, 0);
});

test('a server that breaks the wire is not believed', async () => {
  for (const greeting of [
    // A binary frame where the challenge should be.
    encodeFrame(1, Buffer.from('x')),
    // Not a challenge.
    encodeMessage({ jsonrpc: '2.0', method: 'event', params: {} }),
    // A challenge with a nonce of the wrong size.
    encodeMessage({
      jsonrpc: '2.0',
      method: 'challenge',
      params: { nonce: 'ab', connection: 'c' },
    }),
  ]) {
    const file = await newFile();
    const fake = await impostor(file, greeting);
    const error = await connectError(connect(file, appHello, options()));
    assert.equal(error.fault, 'broken');
    await fake.close();
  }
});

test('a server that never answers hello is given up on', async () => {
  const file = await newFile();
  await impostor(file);
  const error = await connectError(
    connect(file, appHello, options({ handshakeWithinMs: 100 })),
  );
  assert.equal(error.fault, 'timeout');
});

// ---------------------------------------------------------------------------
// The package entry.

const run = promisify(execFile);

test('the built client loads under plain Node, without Electron', async () => {
  const entry = ENTRIES.find((e) => e.from === 'src/client/client.ts');
  assert.ok(entry, 'the client is one of the built entries');
  assert.equal(entry.to, 'client.js');
  const dist = path.join(root, 'dist');
  const projectRoot = path.resolve(__dirname, '..');
  await build(bundleOptions(projectRoot, entry, dist));
  const file = path.join(dist, 'client.js');
  const code = await readFile(file, 'utf8');
  assert.doesNotMatch(code, /require\("electron"\)/);
  const { stdout } = await run(process.execPath, [
    '-e',
    `const c = require(${JSON.stringify(file)}); console.log(typeof c.connect, typeof c.CoreClient, typeof c.CoreCallError);`,
  ]);
  assert.equal(stdout.trim(), 'function function function');
});
