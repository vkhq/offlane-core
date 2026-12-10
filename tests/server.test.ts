// SPDX-License-Identifier: GPL-3.0-or-later
// The core's listening socket, tested on real Unix sockets: only one core
// listens, a crashed core's socket is replaced, a socket that goes is made
// again, peers are turned away before anything they send is read, and a
// connection that breaks the wire's rules is closed. The peer check is a
// fake, as the real one reads code signatures on a Mac.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
  encodeFrame,
  encodeMessage,
  MessageReader,
} from '../src/transport/frames';
import { RunFolderError } from '../src/transport/folder';
import type { PeerInfo, VerifyPeer } from '../src/transport/peer';
import {
  answers,
  listen,
  ListenError,
  MAX_CONNECTIONS,
  type CloseReason,
  type Connection,
  type CoreServer,
  type ListenOptions,
} from '../src/transport/server';
import { FrameKind, type WireFault } from '../shared/core/wire';

const uid = process.getuid?.() ?? 0;
let root = '';
let count = 0;
const servers: CoreServer[] = [];

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'olc-srv-')));
});
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await rm(root, { recursive: true, force: true });
});

/** A fresh place for a core: `<case>/run/core.sock`, folder not yet made. */
const place = async () => {
  const base = path.join(root, `c${(count += 1)}`);
  await mkdir(base);
  return path.join(base, 'run', 'core.sock');
};

const asPeer =
  (peer: Partial<PeerInfo> = {}): VerifyPeer =>
  () => ({ uid, pid: 1234, code: 'own', ...peer });

type Seen = {
  connections: Connection[];
  messages: unknown[];
  closed: { why: CloseReason; fault?: WireFault }[];
  lost: number;
};

const start = async (
  file: string,
  over: Partial<ListenOptions> = {},
): Promise<{ server: CoreServer; seen: Seen }> => {
  const seen: Seen = { connections: [], messages: [], closed: [], lost: 0 };
  const server = await listen(file, {
    uid,
    packaged: true,
    verifyPeer: asPeer(),
    onConnection: (connection) => {
      seen.connections.push(connection);
      return {
        message: (incoming) => {
          seen.messages.push(incoming);
          if (incoming.type === 'request') {
            connection.send({
              jsonrpc: '2.0',
              id: incoming.message.id,
              result: { echo: incoming.message.method },
            });
          }
        },
        closed: (why, fault) => seen.closed.push({ why, fault }),
      };
    },
    onLost: () => {
      seen.lost += 1;
    },
    ...over,
  });
  servers.push(server);
  return { server, seen };
};

/** A client socket that gathers what the core sends. */
const dial = (file: string) =>
  new Promise<{ socket: Socket; read: unknown[]; ended: Promise<void> }>(
    (resolve, reject) => {
      const socket = connect(file);
      const reader = new MessageReader('client');
      const read: unknown[] = [];
      socket.on('data', (chunk: Buffer) => read.push(...reader.push(chunk)));
      const ended = new Promise<void>((done) =>
        socket.once('close', () => done()),
      );
      socket.once('error', () => {});
      socket.once('connect', () => resolve({ socket, read, ended }));
      socket.once('error', reject);
    },
  );

const until = async (what: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const request = (id: number, method: string) =>
  encodeMessage({ jsonrpc: '2.0', id, method });

test('the folder is made 0700 and the socket is the person’s alone', async () => {
  const file = await place();
  const made: string[] = [];
  const before = process.umask();
  await start(file, {
    onMade: async (dir) => {
      made.push(dir);
    },
  });
  assert.equal(process.umask(), before, 'the umask is put back');
  assert.deepEqual(made, [path.dirname(file)]);
  assert.equal((await lstat(path.dirname(file))).mode & 0o7777, 0o700);
  const socket = await lstat(file);
  assert.ok(socket.isSocket());
  assert.equal(socket.mode & 0o077, 0, 'no group or other bits');
  assert.equal(
    await readFile(path.join(path.dirname(file), 'core.lock'), 'utf8'),
    `${process.pid}\n`,
  );
});

test('what must be ready first is waited for before the socket is there, and its failure stops nothing', async () => {
  const file = await place();
  const seen: boolean[] = [];
  const exists = () =>
    lstat(file).then(
      () => true,
      () => false,
    );
  const log: string[] = [];
  await start(file, {
    beforeListening: async () => {
      seen.push(await exists());
      await new Promise((resolve) => setTimeout(resolve, 20));
      seen.push(await exists());
      throw new Error('not ready');
    },
    log: (line) => log.push(line),
  });
  assert.deepEqual(seen, [false, false]);
  assert.equal(await exists(), true);
  assert.deepEqual(log, ['Getting ready to listen failed: not ready']);

  // A core that finds this one running never gets that far.
  let ran = false;
  await assert.rejects(
    start(file, {
      beforeListening: async () => {
        ran = true;
      },
    }),
    (error) =>
      error instanceof ListenError && error.fault === 'already-running',
  );
  assert.equal(ran, false);
});

test('a run folder with the wrong mode is refused', async () => {
  const file = await place();
  await mkdir(path.dirname(file), { mode: 0o755 });
  await assert.rejects(
    start(file),
    (error) => error instanceof RunFolderError && error.fault === 'mode',
  );
});

test('a run folder that is a link is refused', async () => {
  const file = await place();
  const real = path.join(path.dirname(path.dirname(file)), 'real');
  await mkdir(real, { mode: 0o700 });
  const { symlink } = await import('node:fs/promises');
  await symlink(real, path.dirname(file));
  await assert.rejects(
    start(file),
    (error) => error instanceof RunFolderError && error.fault === 'link',
  );
});

test('a socket left by a killed core is replaced', async () => {
  const file = await place();
  await mkdir(path.dirname(file), { mode: 0o700 });
  // A real process listens, then is killed, leaving its socket behind.
  const child = spawn(
    process.execPath,
    [
      '-e',
      `require('net').createServer().listen(process.argv[1], () => console.log('up'))`,
      file,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  await new Promise((resolve) => child.stdout.once('data', resolve));
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  assert.ok((await lstat(file)).isSocket());
  assert.equal(await answers(file), false);

  const { seen } = await start(file);
  const client = await dial(file);
  client.socket.write(request(1, 'core.status'));
  await until(() => client.read.length === 1);
  assert.equal(seen.connections.length, 1);
});

test('with a core already listening, a second one stops', async () => {
  const file = await place();
  const { seen } = await start(file);
  await assert.rejects(
    start(file),
    (error) =>
      error instanceof ListenError &&
      error.fault === 'already-running' &&
      !error.message.includes(root),
  );
  // The first core is untouched, lock included.
  assert.ok(await answers(file));
  assert.equal(
    await readFile(path.join(path.dirname(file), 'core.lock'), 'utf8'),
    `${process.pid}\n`,
  );
  const client = await dial(file);
  client.socket.write(request(1, 'a.b'));
  await until(() => client.read.length === 1);
  // The second core's probe was a connection too; it came and went.
  assert.ok(seen.connections.length >= 1);
});

test('a core that is starting, holding the lock, is waited for', async () => {
  const file = await place();
  const dir = path.dirname(file);
  await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, 'core.lock'), '999\n');
  const alive = (pid: number) => pid === 999;
  await assert.rejects(
    start(file, { pid: 4242, alive, startWaitMs: 200 }),
    (error) => error instanceof ListenError && error.fault === 'starting',
  );
  // Its lock is left alone, and nothing was bound.
  assert.equal(await readFile(path.join(dir, 'core.lock'), 'utf8'), '999\n');
  await assert.rejects(lstat(file), { code: 'ENOENT' });

  // If it comes up while this one waits, this one stops as already running.
  setTimeout(() => {
    createServer().listen(file).unref();
  }, 50);
  await assert.rejects(
    start(file, { pid: 4242, alive, startWaitMs: 1_000 }),
    (error) =>
      error instanceof ListenError && error.fault === 'already-running',
  );
});

test('a crashed core’s lock is taken over', async () => {
  const file = await place();
  const dir = path.dirname(file);
  await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, 'core.lock'), '999\n');
  await start(file, { pid: 4242, alive: () => false });
  assert.equal(await readFile(path.join(dir, 'core.lock'), 'utf8'), '4242\n');
  assert.ok(await answers(file));
});

test('something other than a socket at the path is not removed', async () => {
  const file = await place();
  await mkdir(path.dirname(file), { mode: 0o700 });
  await writeFile(file, 'keep me');
  await assert.rejects(
    start(file),
    (error) => error instanceof ListenError && error.fault === 'occupied',
  );
  assert.equal(await readFile(file, 'utf8'), 'keep me');
  // The lock taken for the attempt is given back.
  await assert.rejects(lstat(path.join(path.dirname(file), 'core.lock')), {
    code: 'ENOENT',
  });
});

test('a peer running as another user is closed before it is read', async () => {
  const file = await place();
  const { seen } = await start(file, { verifyPeer: asPeer({ uid: uid + 1 }) });
  const client = await dial(file);
  client.socket.write(request(1, 'core.status'));
  await client.ended;
  assert.equal(seen.connections.length, 0);
  assert.deepEqual(client.read, []);
});

test('a packaged core closes code it does not recognise', async () => {
  const file = await place();
  const { seen } = await start(file, {
    verifyPeer: asPeer({ code: 'unknown' }),
  });
  const client = await dial(file);
  await client.ended;
  assert.equal(seen.connections.length, 0);
});

test('a peer turned away is logged with why, then told of, so the core can look at its bundle', async () => {
  const file = await place();
  const logged: string[] = [];
  const told: string[] = [];
  await start(file, {
    verifyPeer: asPeer({
      code: 'unknown',
      note: 'it meets none of the requirements; signed as app.offlane.desktop by ABCDE12345',
    }),
    log: (line) => logged.push(line),
    onTurnedAway: (why) => {
      told.push(why);
      throw new Error('a listener that fails');
    },
  });
  const client = await dial(file);
  await client.ended;
  await until(() => told.length === 1);
  assert.deepEqual(told, ['unknown-code']);
  assert.ok(
    logged.includes(
      'A connection was turned away: unknown-code (it meets none of the requirements; signed as app.offlane.desktop by ABCDE12345).',
    ),
    logged.join('\n'),
  );
});

test('an unpackaged core lets unknown code through to be asked for more', async () => {
  const file = await place();
  const { seen } = await start(file, {
    packaged: false,
    verifyPeer: asPeer({ code: 'unknown' }),
  });
  await dial(file);
  await until(() => seen.connections.length === 1);
  assert.equal(seen.connections[0].peer.code, 'unknown');
});

test('a peer check that fails, lies or hangs closes the connection', async () => {
  const checks: VerifyPeer[] = [
    () => null,
    () => {
      throw new Error('no token');
    },
    () => Promise.reject(new Error('no token')),
    () => ({ uid: String(uid), pid: 1, code: 'own' }) as unknown as PeerInfo,
    () => new Promise(() => {}),
  ];
  for (const verifyPeer of checks) {
    const file = await place();
    const { server, seen } = await start(file, {
      verifyPeer,
      verifyPeerMs: 100,
    });
    const client = await dial(file);
    await client.ended;
    assert.equal(seen.connections.length, 0);
    await until(() => server.connections === 0);
  }
});

test('what a peer sends while it is checked is kept, and read once it is let in', async () => {
  const file = await place();
  let letIn: () => void = () => {};
  const { seen } = await start(file, {
    verifyPeer: () =>
      new Promise((resolve) => {
        letIn = () => resolve({ uid, pid: 1, code: 'own' });
      }),
  });
  const client = await dial(file);
  client.socket.write(
    Buffer.concat([request(1, 'a.one'), request(2, 'a.two')]),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(seen.messages.length, 0);
  letIn();
  await until(() => client.read.length === 2);
  assert.deepEqual(
    client.read.map(
      (m) => (m as { message: { result: unknown } }).message.result,
    ),
    [{ echo: 'a.one' }, { echo: 'a.two' }],
  );
});

test(`the connection after ${MAX_CONNECTIONS} open ones is refused`, async () => {
  const file = await place();
  const { server, seen } = await start(file);
  const clients = await Promise.all(
    Array.from({ length: MAX_CONNECTIONS }, () => dial(file)),
  );
  await until(() => seen.connections.length === MAX_CONNECTIONS);
  const extra = await dial(file);
  await extra.ended;
  assert.equal(seen.connections.length, MAX_CONNECTIONS);
  assert.equal(server.connections, MAX_CONNECTIONS);
  // One leaving makes room for one more.
  clients[0].socket.destroy();
  await until(() => server.connections === MAX_CONNECTIONS - 1);
  await dial(file);
  await until(() => seen.connections.length === MAX_CONNECTIONS + 1);
});

test('a frame error closes the connection, and nothing after it is read', async () => {
  const cases: [Buffer, WireFault][] = [
    [encodeFrame(FrameKind.json, Buffer.from('{nope')), 'bad-json'],
    [encodeFrame(FrameKind.binary, Buffer.from([1, 2, 3])), 'bad-kind'],
    [Buffer.from([0xff, 0xff, 0xff, 0xff, 0]), 'too-large'],
    [
      encodeMessage({ jsonrpc: '2.0', id: 1, result: null }),
      'unexpected-message',
    ],
  ];
  for (const [bad, fault] of cases) {
    const file = await place();
    const { seen } = await start(file);
    const client = await dial(file);
    client.socket.write(request(1, 'a.before'));
    await until(() => client.read.length === 1);
    client.socket.write(Buffer.concat([bad, request(2, 'a.after')]));
    await client.ended;
    await until(() => seen.closed.length === 1);
    assert.deepEqual(seen.closed, [{ why: 'frame', fault }]);
    assert.equal(seen.messages.length, 1);
  }
});

test('a handler that throws closes only its own connection', async () => {
  const file = await place();
  const { seen } = await start(file, {
    onConnection: (connection) => {
      seen.connections.push(connection);
      return {
        message: () => {
          throw new Error('bug');
        },
      };
    },
  });
  const bad = await dial(file);
  const good = await dial(file);
  bad.socket.write(request(1, 'a.b'));
  await bad.ended;
  assert.ok(!good.socket.destroyed);
});

test('closing a connection sends what it holds first', async () => {
  const file = await place();
  const { seen } = await start(file, {
    onConnection: (connection) => ({
      message: (incoming) => {
        if (incoming.type !== 'request') return;
        connection.send({
          jsonrpc: '2.0',
          id: incoming.message.id,
          error: { code: -32001, message: 'Say who you are first.' },
        });
        connection.close();
        assert.equal(
          connection.send({ jsonrpc: '2.0', method: 'late' }),
          false,
        );
      },
      closed: (why) => seen.closed.push({ why }),
    }),
  });
  const client = await dial(file);
  client.socket.write(Buffer.concat([request(1, 'a.b'), request(2, 'a.c')]));
  await client.ended;
  assert.equal(client.read.length, 1);
  await until(() => seen.closed.length === 1);
  assert.deepEqual(seen.closed, [{ why: 'server' }]);
});

test('a peer hanging up is told to its handler', async () => {
  const file = await place();
  const { seen } = await start(file);
  const client = await dial(file);
  await until(() => seen.connections.length === 1);
  client.socket.end();
  await until(() => seen.closed.length === 1);
  assert.equal(seen.closed[0].why, 'peer');
});

test('a socket that went missing is made again; open connections carry on', async () => {
  const file = await place();
  const { server, seen } = await start(file);
  const kept = await dial(file);
  await until(() => seen.connections.length === 1);
  assert.equal(await server.check(), 'ok');

  await unlink(file);
  assert.equal(await answers(file), false);
  assert.equal(await server.check(), 'rebound');
  assert.ok(await answers(file));
  assert.equal((await lstat(file)).mode & 0o077, 0);

  kept.socket.write(request(7, 'a.still'));
  await until(() => kept.read.length === 1);
  const again = await dial(file);
  again.socket.write(request(8, 'a.new'));
  await until(() => again.read.length === 1);
  assert.equal(await server.check(), 'ok');
});

test('a whole run folder cleared away is made again, lock and all', async () => {
  const file = await place();
  const { server } = await start(file);
  await rm(path.dirname(file), { recursive: true });
  assert.equal(await server.check(), 'rebound');
  assert.ok(await answers(file));
  assert.equal(
    await readFile(path.join(path.dirname(file), 'core.lock'), 'utf8'),
    `${process.pid}\n`,
  );
});

test('a check touches the lock, so a running core’s lock never looks stale', async () => {
  const file = await place();
  const { server } = await start(file);
  const lock = path.join(path.dirname(file), 'core.lock');
  const { utimes } = await import('node:fs/promises');
  const old = new Date(Date.now() - 10 * 60_000);
  await utimes(lock, old, old);
  assert.equal(await server.check(), 'ok');
  assert.ok(Date.now() - (await lstat(lock)).mtimeMs < 60_000);
});

test('another core answering at the path: this one lets go and leaves it alone', async () => {
  const file = await place();
  const { server, seen } = await start(file);
  await unlink(file);
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(file, resolve));
  const theirs = (await lstat(file)).ino;

  assert.equal(await server.check(), 'taken');
  assert.equal(seen.lost, 1);
  assert.equal(await server.check(), 'taken');
  assert.equal(seen.lost, 1, 'told once');

  await server.close();
  assert.equal((await lstat(file)).ino, theirs, 'their socket is still there');
  assert.ok(await answers(file));
  await new Promise((resolve) => other.close(resolve));
});

test('a failing onLost still leaves the socket to the other core', async () => {
  const file = await place();
  const { server } = await start(file, {
    onLost: () => {
      throw new Error('bug');
    },
  });
  await unlink(file);
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(file, resolve));
  assert.equal(await server.check(), 'taken');
  await server.close();
  assert.ok(await answers(file));
  await new Promise((resolve) => other.close(resolve));
});

test('closing the server closes its connections, its socket and its lock', async () => {
  const file = await place();
  const { server, seen } = await start(file);
  const client = await dial(file);
  await until(() => seen.connections.length === 1);
  await server.close();
  await client.ended;
  await assert.rejects(lstat(file), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(path.dirname(file), 'core.lock')), {
    code: 'ENOENT',
  });
  assert.equal(await server.check(), 'closed');
  // A new core can start in its place at once.
  await start(file);
  assert.ok(await answers(file));
});
