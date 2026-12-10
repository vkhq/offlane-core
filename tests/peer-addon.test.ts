// SPDX-License-Identifier: GPL-3.0-or-later
// The peer identity addon itself, on a Mac, with real sockets and real
// signatures: Apple's own nc, a program signed ad hoc as a fresh build is,
// and Node, which the macOS job runs signed by its publisher's team. Node
// stands in for Offlane's own binary: a core running as Node trusts Node's
// signature as its own, exactly as the packaged core trusts the app's. The
// addon is looked for where OFFLANE_PEER_ADDON says, else in native-out/;
// anywhere else these tests are skipped.

import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';

import {
  fdOf,
  loadPeerAddon,
  nativeVerifyPeer,
  requirementsFor,
  signerFrom,
  type PeerAddon,
} from '../src/native/peer';
import { listen } from '../src/transport/server';

const file =
  process.env.OFFLANE_PEER_ADDON ??
  path.join(__dirname, '..', 'native-out', 'peer_identity.node');
const skip =
  process.platform !== 'darwin'
    ? 'the addon runs only on a Mac'
    : !existsSync(file)
      ? 'the addon is not built (scripts/build-peer-identity.sh)'
      : false;

const run = promisify(execFile);
let addon: PeerAddon | null = null;
let dir = '';
let adhocClient = '';
const children = new Set<ChildProcess>();

before(async () => {
  if (skip) return;
  addon = loadPeerAddon(file);
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'olp-')));
  // A client built here is signed ad hoc by the linker, as any fresh build is.
  const source = path.join(dir, 'client.c');
  await writeFile(
    source,
    [
      '#include <string.h>',
      '#include <sys/socket.h>',
      '#include <sys/un.h>',
      '#include <unistd.h>',
      'int main(int argc, char **argv) {',
      '  if (argc < 2) return 2;',
      '  int fd = socket(AF_UNIX, SOCK_STREAM, 0);',
      '  struct sockaddr_un a; memset(&a, 0, sizeof a); a.sun_family = AF_UNIX;',
      '  strncpy(a.sun_path, argv[1], sizeof a.sun_path - 1);',
      '  if (connect(fd, (struct sockaddr *)&a, sizeof a) != 0) return 1;',
      '  sleep(10);',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
  );
  adhocClient = path.join(dir, 'client');
  await run('xcrun', ['clang', '-o', adhocClient, source]);
});

after(async () => {
  for (const child of children) child.kill();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** A server whose next connection is handed back, unread. */
const serve = async (name: string) => {
  const socketPath = path.join(dir, name);
  const waiting: ((socket: Socket) => void)[] = [];
  const server: Server = createServer({ pauseOnConnect: true }, (socket) => {
    waiting.shift()?.(socket);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    next: () => new Promise<Socket>((resolve) => waiting.push(resolve)),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const start = (command: string, args: string[]) => {
  const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
};

const clients = {
  nc: (socketPath: string) => start('/usr/bin/nc', ['-U', socketPath]),
  adhoc: (socketPath: string) => start(adhocClient, [socketPath]),
  node: (socketPath: string) =>
    start(process.execPath, [
      '-e',
      `require('net').connect(${JSON.stringify(socketPath)}).on('error',()=>{});setTimeout(()=>{},10000)`,
    ]),
};

const fdOrFail = (socket: Socket) => {
  const fd = fdOf(socket);
  assert.ok(fd !== null, 'an accepted socket has a descriptor');
  return fd;
};

test('the addon loads in Node', { skip }, () => {
  assert.ok(addon, 'loadPeerAddon gave null');
});

test(
  'every answer is a promise, and bad arguments are refused',
  { skip },
  async () => {
    assert.ok(addon);
    const raw = require(file) as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    assert.ok(raw.self() instanceof Promise);
    assert.ok(raw.checkSelf('anchor apple') instanceof Promise);
    const refused: [string, unknown[]][] = [
      ['peerOf', []],
      ['peerOf', [-1]],
      ['peerOf', [1.5]],
      ['peerOf', ['3']],
      ['peerOf', [3, 'anchor apple']],
      ['peerOf', [3, ['anchor apple', 7]]],
      ['peerOf', [3, Array.from({ length: 9 }, () => 'anchor apple')]],
      ['check', [3]],
      ['check', [3, '']],
      ['check', [3, 'anchor apple\0 or anchor apple generic']],
      ['check', [3, 'a'.repeat(5000)]],
      ['checkSelf', []],
      ['checkSelf', [42]],
    ];
    for (const [name, args] of refused) {
      assert.throws(
        () => raw[name](...args),
        TypeError,
        `${name}(${String(args)})`,
      );
    }
  },
);

test(
  'a descriptor that is not a connected socket has no peer',
  { skip },
  async () => {
    assert.ok(addon);
    const handle = await open(__filename, 'r');
    try {
      assert.equal(await addon.peerOf(handle.fd, ['anchor apple']), null);
      assert.equal(await addon.check(handle.fd, 'anchor apple'), false);
    } finally {
      await handle.close();
    }
  },
);

test(
  "Apple's nc is seen as itself, and as nothing of ours",
  { skip },
  async (t: TestContext) => {
    assert.ok(addon);
    const server = await serve('nc');
    try {
      const accepted = server.next();
      const child = clients.nc(server.socketPath);
      const socket = await accepted;
      const fd = fdOrFail(socket);
      const began = process.hrtime.bigint();
      const found = (await addon.peerOf(fd, [
        'anchor apple',
        'anchor apple generic and identifier "app.offlane.desktop"',
      ])) as Record<string, unknown>;
      t.diagnostic(
        `first lookup ${(Number(process.hrtime.bigint() - began) / 1e6).toFixed(1)} ms`,
      );
      assert.equal(found.uid, process.getuid?.());
      assert.equal(found.pid, child.pid);
      assert.equal(typeof found.pidversion, 'number');
      assert.equal(found.valid, true);
      assert.equal(found.team, undefined, 'Apple’s own code has no team');
      assert.deepEqual(found.passes, [true, false]);
      assert.equal(await addon.check(fd, 'anchor apple'), true);
      assert.equal(
        await addon.check(
          fd,
          'anchor apple generic and identifier "app.offlane.desktop"',
        ),
        false,
      );
      // A requirement that doesn't parse can only refuse.
      assert.equal(await addon.check(fd, 'this is not a requirement'), false);
      socket.destroy();
    } finally {
      await server.close();
    }
  },
);

test(
  'a program signed ad hoc passes no requirement and has no team',
  { skip },
  async () => {
    assert.ok(addon);
    const server = await serve('ah');
    try {
      const accepted = server.next();
      const child = clients.adhoc(server.socketPath);
      const socket = await accepted;
      const found = (await addon.peerOf(fdOrFail(socket), [
        'anchor apple',
        'anchor apple generic',
      ])) as Record<string, unknown>;
      assert.equal(found.pid, child.pid);
      assert.equal(found.team, undefined);
      assert.deepEqual(found.passes, [false, false]);
      assert.equal(signerFrom(found), null);
      socket.destroy();
    } finally {
      await server.close();
    }
  },
);

test(
  'the core’s own signer gives requirements its own code passes',
  { skip },
  async (t: TestContext) => {
    assert.ok(addon);
    const own = await addon.self();
    t.diagnostic(`this process's code: ${JSON.stringify(own)}`);
    const signer = signerFrom(own);
    const verify = await nativeVerifyPeer(addon);
    if (!signer) {
      // Node signed without a team: the core would be in development mode.
      t.diagnostic('this Node is not signed by a team; no native check');
      assert.equal(verify, null);
      return;
    }
    t.diagnostic(`running as ${signer.id} (${signer.team})`);
    const requirements = requirementsFor(signer);
    assert.equal(await addon.checkSelf(requirements.own), true);
    assert.equal(await addon.checkSelf(requirements.bridge), false);
    // The core is never the launcher, so it can't pass as one either.
    assert.equal(await addon.checkSelf(requirements.launcher), false);
    assert.equal(
      await addon.checkSelf(
        requirementsFor({ ...signer, team: 'ZZZZZ99999' }).own,
      ),
      false,
    );
    assert.ok(verify);
  },
);

test(
  'through the socket server: our own code is let in, others are turned away',
  { skip },
  async (t: TestContext) => {
    assert.ok(addon);
    const verifyPeer = await nativeVerifyPeer(addon);
    if (!verifyPeer) {
      t.skip('this Node is not signed by a team');
      return;
    }
    const uid = process.getuid?.() ?? -1;
    const admitted: { pid: number; code: string }[] = [];
    const turnedAway: string[] = [];
    const core = await listen(path.join(dir, 'run', 'core.sock'), {
      uid,
      packaged: true,
      verifyPeer,
      onConnection: (connection) => {
        admitted.push({ pid: connection.peer.pid, code: connection.peer.code });
        return { message: () => {} };
      },
      onLost: () => {},
      log: (line) => {
        if (line.startsWith('A connection was turned away'))
          turnedAway.push(line);
      },
    });
    const socketPath = path.join(dir, 'run', 'core.sock');
    const waitFor = async (what: () => boolean) => {
      const until = Date.now() + 5_000;
      while (!what() && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    try {
      const node = clients.node(socketPath);
      await waitFor(() => admitted.length > 0);
      assert.deepEqual(admitted, [{ pid: node.pid, code: 'own' }]);

      clients.nc(socketPath);
      clients.adhoc(socketPath);
      await waitFor(() => turnedAway.length >= 2);
      assert.equal(admitted.length, 1, 'nc and an ad hoc build are not let in');
      // Each says why its code isn't known; the words depend on the Mac.
      assert.equal(turnedAway.length, 2);
      for (const line of turnedAway) {
        assert.match(
          line,
          /^A connection was turned away: unknown-code \(.+\)\.$/,
        );
      }
    } finally {
      await core.close();
    }
  },
);

test('many lookups at once all answer', { skip }, async (t: TestContext) => {
  assert.ok(addon);
  const server = await serve('many');
  try {
    const sockets: Socket[] = [];
    for (let i = 0; i < 8; i++) {
      const accepted = server.next();
      clients.nc(server.socketPath);
      sockets.push(await accepted);
    }
    const began = process.hrtime.bigint();
    const found = await Promise.all(
      sockets.map((socket) =>
        addon!.peerOf(fdOrFail(socket), ['anchor apple']),
      ),
    );
    t.diagnostic(
      `8 lookups at once: ${(Number(process.hrtime.bigint() - began) / 1e6).toFixed(1)} ms`,
    );
    for (const one of found) {
      assert.deepEqual((one as Record<string, unknown>).passes, [true]);
    }
    for (const socket of sockets) socket.destroy();
  } finally {
    await server.close();
  }
});
