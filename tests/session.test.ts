// SPDX-License-Identifier: GPL-3.0-or-later
// A connection's life on a real Unix socket: the challenge, `hello` and its
// every refusal, calls as the principal let in, cancelling, and closing,
// which stops the connection's calls but never the jobs it started. The
// peer check, the key lookup and the app's secret are fakes; the server,
// the frames and the method table are the real ones.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { isOwnerKey, connectionOf } from '../shared/core/owner';
import type { Principal } from '../shared/core/principal';
import { ErrorCode } from '../shared/core/wire';
import type { AuditEntry, CallContext } from '../src/api/method';
import { Registry } from '../src/api/registry';
import {
  encodeFrame,
  encodeMessage,
  MessageReader,
  type Incoming,
} from '../src/transport/frames';
import {
  proofFor,
  type FoundGrant,
  type HandshakeEnv,
} from '../src/transport/handshake';
import { Limits } from '../src/transport/limits';
import type { PeerInfo } from '../src/transport/peer';
import { listen, type CoreServer } from '../src/transport/server';
import { Sessions, type SessionOptions } from '../src/transport/session';

const uid = process.getuid?.() ?? 0;
let root = '';
let count = 0;
const servers: CoreServer[] = [];

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'olc-ses-')));
});
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await rm(root, { recursive: true, force: true });
});

const appSecret = randomBytes(32);
const launcherSecret = randomBytes(32);
const devSecret = randomBytes(32);
const KEY = 'olk_session_test_key';
const OTHER_KEY = 'olk_second_grant_key';

const grants: Record<string, FoundGrant> = {
  [KEY]: { id: 'g1', name: 'Claude', scopes: ['catalog.read', 'tools.run'] },
  [OTHER_KEY]: { id: 'g2', name: 'Other', scopes: ['catalog.read'] },
  olk_revoked: {
    id: 'g3',
    name: 'Old',
    scopes: ['catalog.read'],
    revokedAt: '2026-11-01T00:00:00Z',
  },
};

/** A job, as the person's work: it runs on whatever happens to its caller. */
type Job = { id: number; finished: boolean; finish: () => void };

type World = {
  file: string;
  sessions: Sessions;
  jobs: Job[];
  forgotten: string[];
  log: string[];
  audits: { principal: Principal; entry: AuditEntry }[];
  aborted: number[];
  /** Releases the calls to `test.wait` that are still waiting. */
  release: () => void;
  contexts: CallContext[];
};

const makeRegistry = (world: Omit<World, 'file' | 'sessions'>) => {
  const registry = new Registry({ hidden: [root] });
  const waiting = new Set<() => void>();
  world.release = () => {
    for (const go of waiting) go();
    waiting.clear();
  };
  registry.add({
    name: 'test.echo',
    scope: 'catalog.read',
    params: (raw) => raw,
    run: (ctx, params) => {
      world.contexts.push(ctx);
      return { params, owner: ctx.owner };
    },
  });
  registry.add({
    name: 'test.wait',
    scope: 'catalog.read',
    params: (raw) => (raw as { id: number }).id,
    run: (ctx, id) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          world.aborted.push(id);
          resolve({ cancelled: true });
        });
        waiting.add(() => resolve({ cancelled: false }));
      }),
  });
  registry.add({
    name: 'jobs.start',
    scope: 'tools.run',
    params: () => null,
    run: (ctx) => {
      // A job is the person's: it is not tied to the call's signal.
      const job: Job = {
        id: world.jobs.length + 1,
        finished: false,
        finish: () => {
          job.finished = true;
        },
      };
      world.jobs.push(job);
      ctx.audit({ method: 'jobs.start', outcome: 'done' });
      return { job: job.id };
    },
  });
  registry.add({
    name: 'history.list',
    scope: 'history',
    params: () => null,
    run: () => [],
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
    name: 'test.noBytes',
    scope: 'catalog.read',
    params: () => null,
    run: () => ({ binary: true }),
  });
  registry.add({
    name: 'test.huge',
    scope: 'catalog.read',
    params: () => null,
    run: () => ({ text: 'x'.repeat(2 * 1024 * 1024) }),
  });
  return registry;
};

const start = async (
  over: {
    packaged?: boolean;
    peer?: Partial<PeerInfo>;
    handshake?: Partial<HandshakeEnv>;
    session?: Partial<SessionOptions>;
  } = {},
): Promise<World> => {
  const base = path.join(root, `c${(count += 1)}`);
  await mkdir(base);
  const file = path.join(base, 'run', 'core.sock');
  const partial = {
    jobs: [] as Job[],
    forgotten: [] as string[],
    log: [] as string[],
    audits: [] as World['audits'],
    aborted: [] as number[],
    contexts: [] as CallContext[],
    release: () => {},
  };
  const registry = makeRegistry(partial);
  const packaged = over.packaged ?? true;
  const sessions = new Sessions({
    call: (name, ctx, params) => registry.call(name, ctx, params),
    handshake: {
      packaged,
      version: '1.2.0',
      appSecret: async () => appSecret,
      launcherSecret: async () => launcherSecret,
      devSecret: () => devSecret,
      grants: (key) => grants[key] ?? null,
      ...over.handshake,
    },
    forgetConnection: (connection) => partial.forgotten.push(connection),
    audit: (principal, entry) => partial.audits.push({ principal, entry }),
    log: (line) => partial.log.push(line),
    helloWithinMs: 300,
    // These tests refuse many hellos from one fake pid; the limit on that is
    // tested on its own.
    limits: new Limits({ maxFailedHellos: 1_000 }),
    ...over.session,
  });
  const server = await listen(file, {
    uid,
    packaged,
    verifyPeer: () => ({ uid, pid: 4321, code: 'own', ...over.peer }),
    onConnection: sessions.serve,
    onLost: () => {},
  });
  servers.push(server);
  return { file, sessions, ...partial };
};

type Client = {
  socket: Socket;
  read: Incoming[];
  ended: Promise<void>;
  closed: () => boolean;
  /** The challenge the core sent first. */
  nonce: Buffer;
  connection: string;
  send: (value: Buffer) => void;
  next: (ms?: number) => Promise<Incoming>;
};

const until = async (what: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const dial = async (file: string): Promise<Client> => {
  const socket = connect(file);
  const reader = new MessageReader('client');
  const read: Incoming[] = [];
  let taken = 0;
  let closed = false;
  socket.on('data', (chunk: Buffer) => read.push(...reader.push(chunk)));
  socket.on('error', () => {});
  const ended = new Promise<void>((done) =>
    socket.once('close', () => {
      closed = true;
      done();
    }),
  );
  await new Promise((resolve) => socket.once('connect', resolve));
  const next = async (ms = 2_000) => {
    await until(() => read.length > taken, ms);
    return read[taken++];
  };
  const first = await next();
  assert.equal(first.type, 'notification');
  const challenge = first.message as {
    method: string;
    params: { nonce: string; connection: string };
  };
  assert.equal(challenge.method, 'challenge');
  return {
    socket,
    read,
    ended,
    closed: () => closed,
    nonce: Buffer.from(challenge.params.nonce, 'hex'),
    connection: challenge.params.connection,
    send: (value) => socket.write(value),
    next,
  };
};

const request = (id: number, method: string, params?: unknown) =>
  encodeMessage({ jsonrpc: '2.0', id, method, params });

const appHello = (client: Client, over: Record<string, unknown> = {}) => ({
  protocol: [1, 1],
  client: 'app',
  version: '2.0.0',
  build: 'packaged',
  proof: proofFor(appSecret, client.nonce, client.connection).toString('hex'),
  ...over,
});

const bridgeHello = (key = KEY, over: Record<string, unknown> = {}) => ({
  protocol: [1, 1],
  client: 'mcp',
  version: '1.0.0',
  build: 'packaged',
  key,
  ...over,
});

type Answer = {
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
};

const answerOf = (incoming: Incoming): Answer => {
  assert.equal(incoming.type, 'response');
  return incoming.message as Answer;
};

/** Sends `hello` and gives its answer. */
const hello = async (client: Client, params: unknown) => {
  client.send(request(1, 'hello', params));
  return answerOf(await client.next());
};

/** A client that is let in as the app. */
const asApp = async (file: string) => {
  const client = await dial(file);
  const answer = await hello(client, appHello(client));
  assert.ok(answer.result, JSON.stringify(answer));
  return client;
};

/** A refused handshake: one answer with -32001, then the connection closes. */
const refusedOnce = async (client: Client, params: unknown) => {
  const answer = await hello(client, params);
  assert.equal(answer.error?.code, ErrorCode.unauthenticated);
  await client.ended;
  assert.equal(client.read.length, 2, 'the challenge and one answer, no more');
  return answer;
};

test('the core speaks first, with a fresh challenge on each connection', async () => {
  const world = await start();
  const a = await dial(world.file);
  const b = await dial(world.file);
  assert.equal(a.nonce.length, 32);
  assert.notDeepEqual(a.nonce, b.nonce);
  assert.notEqual(a.connection, b.connection);
  assert.match(a.connection, /^[A-Za-z0-9_-]{16}$/);
  a.socket.destroy();
  b.socket.destroy();
});

test('the app with the right proof is let in and its calls are its own', async () => {
  const world = await start();
  const client = await dial(world.file);
  const answer = await hello(client, appHello(client));
  const welcome = answer.result as {
    protocol: number;
    core: string;
    principal: { kind: string; name: string };
    scopes: string[];
    connection: string;
  };
  assert.equal(welcome.protocol, 1);
  assert.equal(welcome.core, '1.2.0');
  assert.deepEqual(welcome.principal, { kind: 'app', name: 'Offlane' });
  assert.equal(welcome.connection, client.connection);
  assert.ok(welcome.scopes.includes('launcher'));
  assert.ok(!welcome.scopes.includes('files.granted'));

  client.send(request(2, 'test.echo', { a: 1 }));
  const echo = answerOf(await client.next());
  assert.equal(echo.id, 2);
  const result = echo.result as { params: unknown; owner: string };
  assert.deepEqual(result.params, { a: 1 });
  assert.ok(isOwnerKey(result.owner));
  assert.equal(connectionOf(result.owner as never), client.connection);
  assert.deepEqual(world.contexts[0].principal, { kind: 'app' });

  client.send(request(3, 'no.such'));
  assert.equal(answerOf(await client.next()).error?.code, ErrorCode.noMethod);
  assert.equal(world.sessions.list().length, 1);
  client.socket.destroy();
  await until(() => world.sessions.size === 0);
});

test('no hello within the deadline closes the connection unanswered', async () => {
  const world = await start();
  const client = await dial(world.file);
  const began = Date.now();
  await client.ended;
  assert.ok(Date.now() - began >= 250);
  assert.equal(client.read.length, 1, 'only the challenge');
  assert.ok(world.log.some((line) => line.includes('no hello in time')));
});

test('a hello after the deadline is never answered', async () => {
  const world = await start();
  const client = await dial(world.file);
  await new Promise((resolve) => setTimeout(resolve, 400));
  client.send(request(1, 'hello', appHello(client)));
  await client.ended;
  assert.equal(client.read.length, 1);
});

test('a key check that never ends can’t hold the connection open', async () => {
  const world = await start({
    peer: { code: 'bridge' },
    handshake: { grants: () => new Promise<null>(() => {}) },
  });
  const client = await dial(world.file);
  client.send(request(1, 'hello', bridgeHello()));
  await client.ended;
  assert.equal(client.read.length, 1);
});

test('a call before hello is refused once, and the connection closed', async () => {
  const world = await start();
  const client = await dial(world.file);
  client.send(request(5, 'test.echo'));
  const answer = answerOf(await client.next());
  assert.equal(answer.id, 5);
  assert.equal(answer.error?.code, ErrorCode.unauthenticated);
  await client.ended;
  assert.equal(world.contexts.length, 0, 'the method never ran');
});

test('a notification before hello closes the connection', async () => {
  const world = await start();
  const client = await dial(world.file);
  client.send(encodeMessage({ jsonrpc: '2.0', method: 'hello', params: {} }));
  await client.ended;
  assert.equal(client.read.length, 1);
});

test('a call sent before hello is answered is refused, not run', async () => {
  let let_go = () => {};
  const world = await start({
    peer: { code: 'bridge' },
    handshake: {
      grants: (key) =>
        new Promise((resolve) => {
          let_go = () => resolve(grants[key] ?? null);
        }),
    },
  });
  const client = await dial(world.file);
  client.send(
    Buffer.concat([
      request(1, 'hello', bridgeHello()),
      request(2, 'test.echo'),
    ]),
  );
  const answer = answerOf(await client.next());
  assert.equal(answer.id, 2);
  assert.equal(answer.error?.code, ErrorCode.unauthenticated);
  let_go();
  await client.ended;
  assert.equal(client.read.length, 2, 'hello itself was never answered');
  assert.equal(world.contexts.length, 0);
});

test('a second hello is refused and closes the connection', async () => {
  const world = await start();
  const client = await asApp(world.file);
  client.send(request(2, 'hello', appHello(client)));
  const answer = answerOf(await client.next());
  assert.equal(answer.error?.code, ErrorCode.unauthenticated);
  await client.ended;
});

test('the app is refused from a bridge, and without the right proof', async () => {
  const fromBridge = await start({ peer: { code: 'bridge' } });
  const a = await dial(fromBridge.file);
  await refusedOnce(a, appHello(a));

  const world = await start();
  const b = await dial(world.file);
  await refusedOnce(b, appHello(b, { proof: undefined }));
  const c = await dial(world.file);
  await refusedOnce(c, appHello(c, { proof: randomBytes(32).toString('hex') }));

  // A proof for another connection's challenge: the one a client could copy
  // from a connection it watched.
  const d = await dial(world.file);
  const e = await dial(world.file);
  await refusedOnce(e, appHello(d));
  const f = await dial(world.file);
  await refusedOnce(f, {
    ...appHello(f),
    proof: proofFor(appSecret, randomBytes(32), f.connection).toString('hex'),
  });
  const g = await dial(world.file);
  await refusedOnce(g, {
    ...appHello(g),
    proof: proofFor(appSecret, g.nonce, 'another').toString('hex'),
  });
  d.socket.destroy();
  assert.ok(
    world.log.every((line) => !line.includes(appSecret.toString('hex'))),
  );
});

test('unknown kinds, and the launcher from any program but its own, are refused', async () => {
  const world = await start();
  // The app's own binary can't say it is the launcher.
  const a = await dial(world.file);
  await refusedOnce(a, appHello(a, { client: 'launcher' }));
  const b = await dial(world.file);
  await refusedOnce(b, appHello(b, { client: 'browser' }));
  const c = await dial(world.file);
  await refusedOnce(c, { nonsense: true });
  // Nor can the bridge, even with a valid key.
  const bridged = await start({ peer: { code: 'bridge' } });
  const d = await dial(bridged.file);
  await refusedOnce(d, appHello(d, { client: 'launcher' }));
  const e = await dial(bridged.file);
  await refusedOnce(e, bridgeHello(KEY, { client: 'launcher' }));
});

test('Offlane’s launcher is let in as the launcher, and reaches nothing else', async () => {
  const world = await start({ peer: { code: 'launcher' } });
  const client = await dial(world.file);
  const answer = await hello(
    client,
    appHello(client, {
      client: 'launcher',
      proof: proofFor(launcherSecret, client.nonce, client.connection).toString(
        'hex',
      ),
    }),
  );
  assert.deepEqual(answer.result, {
    protocol: 1,
    core: '1.2.0',
    principal: { kind: 'launcher', name: 'Offlane Launcher' },
    scopes: ['catalog.read', 'launcher'],
    connection: client.connection,
  });
  client.send(request(2, 'test.echo', { a: 1 }));
  const echo = answerOf(await client.next());
  assert.deepEqual((echo.result as { params: unknown }).params, { a: 1 });
  assert.deepEqual(world.contexts[0].principal, { kind: 'launcher' });
  assert.equal(
    connectionOf(world.contexts[0].owner),
    client.connection,
    'what it opens is keyed by its own connection',
  );
  client.send(request(3, 'jobs.start'));
  assert.equal(answerOf(await client.next()).error?.code, ErrorCode.forbidden);
  client.send(request(4, 'history.list'));
  assert.equal(answerOf(await client.next()).error?.code, ErrorCode.forbidden);
  // Without the answer to the challenge, the launcher's signature is not
  // enough.
  const unproven = await dial(world.file);
  await refusedOnce(
    unproven,
    appHello(unproven, { client: 'launcher', proof: undefined }),
  );
  client.socket.destroy();
  await until(() => world.forgotten.includes(client.connection));
});

test('a bridge with a valid key is its grant, and only that', async () => {
  const world = await start({ peer: { code: 'bridge' } });
  const client = await dial(world.file);
  const answer = await hello(client, bridgeHello());
  assert.deepEqual(answer.result, {
    protocol: 1,
    core: '1.2.0',
    principal: { kind: 'grant', grant: 'g1', name: 'Claude' },
    scopes: ['catalog.read', 'tools.run'],
    connection: client.connection,
  });
  client.send(request(2, 'history.list'));
  assert.equal(answerOf(await client.next()).error?.code, ErrorCode.forbidden);
  client.send(request(3, 'jobs.start'));
  assert.ok(answerOf(await client.next()).result);
  // What a grant does is audited, what it was refused as well.
  assert.deepEqual(
    world.audits.map((audit) => [audit.entry.method, audit.entry.outcome]),
    [
      ['history.list', 'refused'],
      ['jobs.start', 'done'],
    ],
  );
  assert.deepEqual(world.audits[1].principal, {
    kind: 'grant',
    grant: 'g1',
    name: 'Claude',
  });
  assert.ok(world.log.every((line) => !line.includes(KEY)));
  client.socket.destroy();
});

test('what the app does is not written to the grants’ audit log', async () => {
  const world = await start();
  const client = await asApp(world.file);
  client.send(request(2, 'jobs.start'));
  assert.ok(answerOf(await client.next()).result);
  assert.equal(world.audits.length, 0);
  client.socket.destroy();
});

test('a revoked or unknown key, or none, is refused', async () => {
  const world = await start({ peer: { code: 'bridge' } });
  for (const params of [
    bridgeHello('olk_revoked'),
    bridgeHello('olk_unknown'),
    bridgeHello(KEY, { key: undefined }),
  ]) {
    const client = await dial(world.file);
    const answer = await refusedOnce(client, params);
    assert.ok(!answer.error?.message.includes('olk_'));
  }
  assert.ok(world.log.every((line) => !line.includes('olk_')));
});

test('a key check that fails is refused, and says nothing of why', async () => {
  const world = await start({
    peer: { code: 'bridge' },
    handshake: {
      grants: () => {
        throw new Error(`grants.json at ${root} is broken`);
      },
    },
  });
  const client = await dial(world.file);
  const answer = await refusedOnce(client, bridgeHello());
  assert.ok(!answer.error?.message.includes(root));
});

test('a hello that couldn’t be checked is logged with the error’s code, never its words', async () => {
  const words = `couldn't read ${root}/app-secret: ${appSecret.toString('hex')}`;
  const cases: [thrown: unknown, line: string][] = [
    // The Keychain's status, as its native part gives it.
    [
      Object.assign(new Error(words), { code: -25308 }),
      "A hello from pid 4321 couldn't be checked (code -25308).",
    ],
    // Node's code for a file that couldn't be read.
    [
      Object.assign(new Error(words), { code: 'EACCES' }),
      "A hello from pid 4321 couldn't be checked (code EACCES).",
    ],
    // No code, but a name of its own.
    [
      new RangeError(words),
      "A hello from pid 4321 couldn't be checked (RangeError).",
    ],
    // Nothing to go by: the line as it always was.
    [new Error(words), "A hello from pid 4321 couldn't be checked."],
    [words, "A hello from pid 4321 couldn't be checked."],
    // A code that isn't one is left out.
    [
      Object.assign(new Error(words), { code: appSecret.toString('hex') }),
      "A hello from pid 4321 couldn't be checked.",
    ],
  ];
  for (const [thrown, line] of cases) {
    const world = await start({
      handshake: {
        appSecret: async () => {
          throw thrown;
        },
      },
    });
    const client = await dial(world.file);
    const answer = await refusedOnce(client, appHello(client));
    assert.ok(!answer.error?.message.includes(root));
    assert.deepEqual(world.log, [line]);
  }
});

test('a packaged core refuses the development secret and development clients', async () => {
  const world = await start();
  const a = await dial(world.file);
  await refusedOnce(a, appHello(a, { dev: devSecret.toString('hex') }));
  const b = await dial(world.file);
  await refusedOnce(
    b,
    appHello(b, { build: 'development', dev: devSecret.toString('hex') }),
  );
});

test('a development core lets in development clients with its secret, and no others', async () => {
  const world = await start({ packaged: false, peer: { code: 'unknown' } });
  const devHello = (client: Client, over: Record<string, unknown> = {}) =>
    appHello(client, {
      build: 'development',
      proof: undefined,
      dev: devSecret.toString('hex'),
      ...over,
    });
  const a = await dial(world.file);
  const answer = await hello(a, devHello(a));
  assert.equal(
    (answer.result as { principal: { kind: string } }).principal.kind,
    'app',
  );
  const b = await dial(world.file);
  await refusedOnce(b, devHello(b, { dev: undefined }));
  const c = await dial(world.file);
  await refusedOnce(c, devHello(c, { dev: randomBytes(32).toString('hex') }));
  const d = await dial(world.file);
  await refusedOnce(d, appHello(d));
  a.socket.destroy();
});

test('versions with nothing in common are refused', async () => {
  const world = await start();
  const client = await dial(world.file);
  await refusedOnce(client, appHello(client, { protocol: [2, 5] }));
});

test('closing a connection cancels its calls and lets go of what it held, never its jobs', async () => {
  const world = await start();
  const client = await asApp(world.file);
  client.send(request(2, 'jobs.start'));
  assert.ok(answerOf(await client.next()).result);
  client.send(request(3, 'test.wait', { id: 3 }));
  await until(() => world.sessions.list().length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));

  client.socket.destroy();
  await until(() => world.forgotten.length === 1);
  assert.deepEqual(world.forgotten, [client.connection]);
  assert.deepEqual(world.aborted, [3]);
  assert.equal(world.jobs.length, 1);
  assert.equal(world.jobs[0].finished, false, 'the job is still running');
  world.jobs[0].finish();
  assert.equal(world.jobs[0].finished, true);
  await until(() => world.sessions.size === 0);
});

test('cancel stops one call and the connection goes on', async () => {
  const world = await start();
  const client = await asApp(world.file);
  client.send(request(2, 'test.wait', { id: 2 }));
  client.send(request(3, 'test.wait', { id: 3 }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  client.send(
    encodeMessage({ jsonrpc: '2.0', method: 'cancel', params: { id: 2 } }),
  );
  const answer = answerOf(await client.next());
  assert.equal(answer.id, 2);
  assert.deepEqual(answer.result, { cancelled: true });
  assert.deepEqual(world.aborted, [2]);
  world.release();
  assert.deepEqual(answerOf(await client.next()).result, { cancelled: false });
  client.send(request(4, 'test.echo'));
  assert.equal(answerOf(await client.next()).id, 4);
  client.socket.destroy();
});

test('one id can’t be under way twice, and the calls at once are limited', async () => {
  const world = await start({ session: { maxInFlight: 2 } });
  const client = await asApp(world.file);
  client.send(request(2, 'test.wait', { id: 2 }));
  client.send(request(2, 'test.wait', { id: 2 }));
  assert.equal(answerOf(await client.next()).error?.code, ErrorCode.invalid);
  client.send(request(3, 'test.wait', { id: 3 }));
  client.send(request(4, 'test.wait', { id: 4 }));
  const refused = answerOf(await client.next());
  assert.equal(refused.id, 4);
  assert.equal(refused.error?.code, ErrorCode.rateLimited);
  world.release();
  await client.next();
  await client.next();
  client.socket.destroy();
});

test('a binary answer is followed by its bytes; a promise of bytes not kept is an error', async () => {
  const world = await start();
  const client = await asApp(world.file);
  client.send(request(2, 'test.picture', { size: 100 }));
  assert.deepEqual(answerOf(await client.next()).result, {
    binary: true,
    size: 100,
  });
  const bytes = await client.next();
  assert.equal(bytes.type, 'binary');
  assert.equal(bytes.type === 'binary' && bytes.bytes.length, 100);

  client.send(request(3, 'test.noBytes'));
  assert.equal(answerOf(await client.next()).error?.code, ErrorCode.failed);
  client.send(request(4, 'test.echo'));
  assert.equal(answerOf(await client.next()).id, 4, 'still in step');
  client.socket.destroy();
});

test('an answer too large to send is told as an error', async () => {
  const world = await start();
  const client = await asApp(world.file);
  client.send(request(2, 'test.huge'));
  const answer = answerOf(await client.next());
  assert.equal(answer.id, 2);
  assert.equal(answer.error?.code, ErrorCode.failed);
  client.socket.destroy();
});

test('revoking a grant cuts its connections at once, and no one else’s', async () => {
  const world = await start({ peer: { code: 'bridge' } });
  const first = await dial(world.file);
  assert.ok((await hello(first, bridgeHello())).result);
  const second = await dial(world.file);
  assert.ok((await hello(second, bridgeHello())).result);
  const other = await dial(world.file);
  assert.ok((await hello(other, bridgeHello(OTHER_KEY))).result);
  first.send(request(2, 'test.wait', { id: 2 }));
  first.send(request(3, 'jobs.start'));
  await first.next();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(world.sessions.closeGrant('g1'), 2);
  await first.ended;
  await second.ended;
  assert.deepEqual(world.aborted, [2]);
  assert.equal(world.jobs[0].finished, false, 'its job goes on');
  other.send(request(2, 'test.echo'));
  assert.equal(answerOf(await other.next()).id, 2);
  assert.equal(world.sessions.closeGrant('g1'), 0);
  other.socket.destroy();
});

test('frames that break the wire close the connection and let go of it', async () => {
  const world = await start();
  const client = await asApp(world.file);
  client.send(encodeFrame(1, Buffer.from('bytes the core never takes')));
  await client.ended;
  await until(() => world.forgotten.length === 1);
});
