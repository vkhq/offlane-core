// SPDX-License-Identifier: GPL-3.0-or-later
// The limits as a client meets them, on a real Unix socket: a process that
// keeps failing to say hello is turned away for a while, a grant can't open
// more than its connections or call faster than its allowance, and none of
// that touches the app. The peer check and the key lookup are fakes; the
// server, the frames, the sessions and the method table are the real ones.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { ErrorCode } from '../shared/core/wire';
import { Registry } from '../src/api/registry';
import {
  encodeMessage,
  MessageReader,
  type Incoming,
} from '../src/transport/frames';
import { type FoundGrant } from '../src/transport/handshake';
import { Limits } from '../src/transport/limits';
import { listen, type CoreServer } from '../src/transport/server';
import { Sessions } from '../src/transport/session';

const uid = process.getuid?.() ?? 0;
let root = '';
let count = 0;
const servers: CoreServer[] = [];

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'olc-lim-')));
});
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await rm(root, { recursive: true, force: true });
});

const grants: Record<string, FoundGrant> = {
  olk_first: { id: 'g1', name: 'Claude', scopes: ['catalog.read'] },
  olk_second: { id: 'g2', name: 'Other', scopes: ['catalog.read'] },
};

type World = {
  file: string;
  sessions: Sessions;
  limits: Limits;
  /** The pid the fake peer check gives the next connection. */
  pid: { next: number };
  /** Moves the limits' clock. */
  move: (ms: number) => void;
  ran: () => number;
};

const start = async (code: 'own' | 'bridge' = 'bridge'): Promise<World> => {
  const base = path.join(root, `c${(count += 1)}`);
  await mkdir(base);
  const file = path.join(base, 'run', 'core.sock');
  let now = 1_000;
  let ran = 0;
  const limits = new Limits({ now: () => now });
  const registry = new Registry({ hidden: [root] });
  registry.add({
    name: 'test.echo',
    scope: 'catalog.read',
    params: (raw) => raw,
    run: () => {
      ran += 1;
      return 'ok';
    },
  });
  const sessions = new Sessions({
    call: (name, ctx, params) => registry.call(name, ctx, params),
    handshake: {
      // A development core, so the app needs no proof here: the handshake's
      // own tests cover that. The secret is the fixed one below.
      packaged: false,
      version: '1.2.0',
      appSecret: async () => Buffer.alloc(32, 1),
      devSecret: () => Buffer.alloc(32, 2),
      grants: (key) => grants[key] ?? null,
    },
    forgetConnection: () => {},
    helloWithinMs: 300,
    limits,
  });
  const pid = { next: 4321 };
  const server = await listen(file, {
    uid,
    packaged: false,
    verifyPeer: () => ({ uid, pid: pid.next, code }),
    onConnection: sessions.serve,
    onLost: () => {},
  });
  servers.push(server);
  return {
    file,
    sessions,
    limits,
    pid,
    move: (ms) => {
      now += ms;
    },
    ran: () => ran,
  };
};

type Client = {
  socket: Socket;
  ended: Promise<void>;
  send: (id: number, method: string, params?: unknown) => void;
  next: () => Promise<Answer>;
};

type Answer = {
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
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
  socket.on('data', (chunk: Buffer) => read.push(...reader.push(chunk)));
  socket.on('error', () => {});
  const ended = new Promise<void>((done) => socket.once('close', done));
  await new Promise((resolve) => socket.once('connect', resolve));
  const take = async () => {
    await until(() => read.length > taken);
    return read[taken++];
  };
  const challenge = await take();
  assert.equal(challenge.type, 'notification');
  return {
    socket,
    ended,
    send: (id, method, params) =>
      socket.write(encodeMessage({ jsonrpc: '2.0', id, method, params })),
    next: async () => {
      const incoming = await take();
      assert.equal(incoming.type, 'response');
      return incoming.message as Answer;
    },
  };
};

const helloFor = (over: Record<string, unknown> = {}) => ({
  protocol: [1, 1],
  client: 'mcp',
  version: '1.0.0',
  build: 'development',
  key: 'olk_first',
  dev: Buffer.alloc(32, 2).toString('hex'),
  ...over,
});

const appHello = () => helloFor({ client: 'app', key: undefined });

/** Says hello and gives the answer. */
const hello = async (client: Client, params: unknown) => {
  client.send(1, 'hello', params);
  return client.next();
};

/** A client let in with `params`. */
const letIn = async (file: string, params: unknown = helloFor()) => {
  const client = await dial(file);
  const answer = await hello(client, params);
  assert.ok(answer.result, JSON.stringify(answer));
  return client;
};

/** A hello refused with `code`, after which the connection closes. */
const refused = async (file: string, params: unknown, code: number) => {
  const client = await dial(file);
  const answer = await hello(client, params);
  assert.equal(answer.error?.code, code, JSON.stringify(answer));
  await client.ended;
  return answer;
};

test('a process that fails three hellos is turned away for a minute, even with a good one', async () => {
  const world = await start();
  for (let i = 0; i < 3; i += 1) {
    await refused(
      world.file,
      helloFor({ key: 'olk_wrong' }),
      ErrorCode.unauthenticated,
    );
  }
  const answer = await refused(world.file, helloFor(), ErrorCode.rateLimited);
  assert.ok(!answer.error?.message.includes('olk_'));

  world.pid.next = 4322;
  const other = await letIn(world.file);
  other.socket.destroy();

  world.pid.next = 4321;
  world.move(60_000);
  const back = await letIn(world.file);
  back.socket.destroy();
});

test('calling before hello and saying none in time both count as failing', async () => {
  const world = await start();
  const early = await dial(world.file);
  early.send(1, 'test.echo');
  assert.equal((await early.next()).error?.code, ErrorCode.unauthenticated);
  await early.ended;
  const silent = await dial(world.file);
  await silent.ended;
  await refused(
    world.file,
    helloFor({ key: 'olk_wrong' }),
    ErrorCode.unauthenticated,
  );
  await refused(world.file, helloFor(), ErrorCode.rateLimited);
});

test('a client that connects and hangs up without a word is not counted', async () => {
  const world = await start();
  for (let i = 0; i < 5; i += 1) {
    const probe = await dial(world.file);
    probe.socket.destroy();
    await probe.ended;
  }
  const client = await letIn(world.file);
  client.socket.destroy();
});

test('a grant may have eight connections; a ninth is refused, and a place given back is free again', async () => {
  const world = await start();
  const open: Client[] = [];
  for (let i = 0; i < 8; i += 1) open.push(await letIn(world.file));
  const answer = await refused(world.file, helloFor(), ErrorCode.rateLimited);
  assert.match(answer.error?.message ?? '', /too many connections/i);

  const other = await letIn(world.file, helloFor({ key: 'olk_second' }));

  open[0].socket.destroy();
  await until(() => world.limits.grantConnections('g1') === 7);
  open[0] = await letIn(world.file);

  // Refusing the ninth isn't a failed hello: the process isn't turned away.
  assert.equal(world.limits.helloRefused(4321), false);

  assert.equal(world.sessions.closeGrant('g1'), 8);
  assert.equal(world.limits.grantConnections('g1'), 0);
  for (const client of open) await client.ended;
  other.socket.destroy();
});

test('a grant calling faster than its allowance is refused, across all its connections', async () => {
  const world = await start();
  const a = await letIn(world.file);
  const b = await letIn(world.file);
  const answers: Answer[] = [];
  for (let i = 0; i < 40; i += 1) {
    a.send(100 + i, 'test.echo');
    b.send(100 + i, 'test.echo');
  }
  for (let i = 0; i < 40; i += 1) {
    answers.push(await a.next(), await b.next());
  }
  const ok = answers.filter((answer) => answer.result === 'ok').length;
  const tooFast = answers.filter(
    (answer) => answer.error?.code === ErrorCode.rateLimited,
  ).length;
  assert.equal(ok, 60);
  assert.equal(tooFast, 20);
  assert.equal(world.ran(), 60, 'a refused call never runs');

  // Calls for methods that don't exist count too. A refusal is answered at
  // once, ahead of calls still being looked up, so only the counts matter.
  world.move(100);
  for (let i = 0; i < 4; i += 1) a.send(200 + i, 'no.such');
  const codes: (number | undefined)[] = [];
  for (let i = 0; i < 4; i += 1) codes.push((await a.next()).error?.code);
  assert.equal(codes.filter((c) => c === ErrorCode.noMethod).length, 3);
  assert.equal(codes.filter((c) => c === ErrorCode.rateLimited).length, 1);

  world.move(1_000);
  a.send(300, 'test.echo');
  assert.equal((await a.next()).result, 'ok', 'the allowance refills');
  a.socket.destroy();
  b.socket.destroy();
});

test('the app is held to neither a grant’s calls nor its connections', async () => {
  const world = await start('own');
  const clients: Client[] = [];
  for (let i = 0; i < 10; i += 1)
    clients.push(await letIn(world.file, appHello()));
  const app = clients[0];
  for (let i = 0; i < 63; i += 1) app.send(100 + i, 'test.echo');
  for (let i = 0; i < 63; i += 1) assert.equal((await app.next()).result, 'ok');
  for (let i = 0; i < 63; i += 1) app.send(200 + i, 'test.echo');
  for (let i = 0; i < 63; i += 1) assert.equal((await app.next()).result, 'ok');
  for (const client of clients) client.socket.destroy();
});

test('sessions keep limits of their own when none are given', async () => {
  const base = path.join(root, `c${(count += 1)}`);
  await mkdir(base);
  const file = path.join(base, 'run', 'core.sock');
  const registry = new Registry({ hidden: [root] });
  const sessions = new Sessions({
    call: (name, ctx, params) => registry.call(name, ctx, params),
    handshake: {
      packaged: false,
      version: '1.2.0',
      appSecret: async () => Buffer.alloc(32, 1),
      devSecret: () => Buffer.alloc(32, 2),
      grants: (key) => grants[key] ?? null,
    },
    forgetConnection: () => {},
  });
  const server = await listen(file, {
    uid,
    packaged: false,
    verifyPeer: () => ({ uid, pid: 9999, code: 'bridge' }),
    onConnection: sessions.serve,
    onLost: () => {},
  });
  servers.push(server);
  for (let i = 0; i < 3; i += 1) {
    await refused(
      file,
      helloFor({ key: 'olk_wrong' }),
      ErrorCode.unauthenticated,
    );
  }
  await refused(file, helloFor(), ErrorCode.rateLimited);
});
