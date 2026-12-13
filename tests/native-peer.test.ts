// SPDX-License-Identifier: GPL-3.0-or-later
// The decisions around the peer identity addon, run with a fake addon: which
// requirements the core's own signature gives, how a peer's answer becomes
// `own`, `bridge`, `launcher` or `unknown`, and that every doubt refuses. The addon
// itself is tested on a Mac, in peer-addon.test.ts.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';

import {
  BRIDGE_SUFFIX,
  fdOf,
  LAUNCHER_ID,
  loadPeerAddon,
  nativeVerifyPeer,
  PEER_ADDON_FILE,
  peerAddonPath,
  peerFrom,
  requirementsFor,
  SHORTCUTS_SUFFIX,
  signerFrom,
  verifyPeerWith,
  type PeerAddon,
} from '../src/native/peer';

const TEAM = 'ABCDE12345';
const ID = 'app.offlane.desktop';
const OWN = `anchor apple generic and certificate leaf[subject.OU] = "${TEAM}" and identifier "${ID}"`;
const BRIDGE = `anchor apple generic and certificate leaf[subject.OU] = "${TEAM}" and identifier "${ID}.mcp"`;
const LAUNCHER = `anchor apple generic and certificate leaf[subject.OU] = "${TEAM}" and identifier "app.offlane.launcher"`;
const SHORTCUTS = `anchor apple generic and certificate leaf[subject.OU] = "${TEAM}" and identifier "${ID}.shortcuts"`;
const ALL = {
  own: OWN,
  bridge: BRIDGE,
  launcher: LAUNCHER,
  shortcuts: SHORTCUTS,
};

const socketWithFd = (fd: unknown) =>
  ({ _handle: { fd } }) as unknown as Socket;

type Calls = { peerOf: unknown[][]; checkSelf: string[] };

const fakeAddon = (
  answers: {
    self?: unknown;
    checkSelf?: unknown;
    peerOf?: unknown;
  },
  calls: Calls = { peerOf: [], checkSelf: [] },
): PeerAddon => ({
  peerOf: (fd, requirements) => {
    calls.peerOf.push([fd, requirements]);
    return Promise.resolve(answers.peerOf);
  },
  check: () => Promise.resolve(false),
  self: () => Promise.resolve(answers.self),
  checkSelf: (requirement) => {
    calls.checkSelf.push(requirement);
    return Promise.resolve(answers.checkSelf);
  },
});

test('the requirements name each program exactly, from the core’s signer', () => {
  assert.deepEqual(requirementsFor({ team: TEAM, id: ID }), ALL);
  assert.equal(BRIDGE_SUFFIX, '.mcp');
  assert.equal(LAUNCHER_ID, 'app.offlane.launcher');
  assert.equal(SHORTCUTS_SUFFIX, '.shortcuts');
  const { own, bridge, launcher, shortcuts } = requirementsFor({
    team: TEAM,
    id: ID,
  });
  // Never "one of ours": each requirement admits one program alone.
  assert.doesNotMatch(shortcuts, /\bor\b/);
  assert.doesNotMatch(own, /\bor\b/);
  assert.doesNotMatch(bridge, /\bor\b/);
  assert.doesNotMatch(launcher, /\bor\b/);
  // The launcher is its own app: another identifier of the core's (a
  // development signing, say) still names the same launcher, and the team
  // is always the core's.
  assert.equal(
    requirementsFor({ team: 'ZZZZZ99999', id: 'app.example.other' }).launcher,
    LAUNCHER.replace(TEAM, 'ZZZZZ99999'),
  );
});

test('a signer is read only from a valid signature with a team', () => {
  assert.deepEqual(signerFrom({ valid: true, team: TEAM, id: ID, status: 0 }), {
    team: TEAM,
    id: ID,
  });
  const refused: unknown[] = [
    null,
    undefined,
    'signed',
    {},
    // Unsigned or ad hoc: no team.
    { valid: true, id: ID },
    { valid: true, team: '', id: ID },
    // A signature that doesn't hold.
    { valid: false, team: TEAM, id: ID },
    { valid: 'true', team: TEAM, id: ID },
    { valid: true, team: TEAM },
    { valid: true, team: TEAM, id: 7 },
  ];
  for (const found of refused) {
    assert.equal(signerFrom(found), null, JSON.stringify(found));
  }
});

test('nothing that could change a requirement’s meaning gets into one', () => {
  const badTeams = [
    'abcde12345',
    'ABCDE1234',
    'ABCDE123456',
    'ABCDE1234"',
    '" or anchor',
    'ABCDE 2345',
  ];
  for (const team of badTeams) {
    assert.equal(signerFrom({ valid: true, team, id: ID }), null, team);
    assert.throws(() => requirementsFor({ team, id: ID }));
  }
  const badIds = [
    '',
    'app.offlane.desktop" or identifier "x',
    'app.offlane.desktop or anchor apple',
    'app.offlane..desktop',
    '.app.offlane',
    'app.offlane.',
    'app.offlane.desk\ntop',
    'app.offlane.desk\0top',
    'app.offlane.déşktop',
    `app.${'a'.repeat(200)}`,
  ];
  for (const id of badIds) {
    assert.equal(signerFrom({ valid: true, team: TEAM, id }), null, id);
    assert.throws(() => requirementsFor({ team: TEAM, id }));
  }
});

test('a peer is our own binary, the bridge or the launcher only when it passes that one', () => {
  const peer = (passes: unknown, valid: unknown = true) =>
    peerFrom({ uid: 501, pid: 812, pidversion: 3, valid, passes, status: 0 });
  assert.deepEqual(peer([true, false, false, false]), {
    uid: 501,
    pid: 812,
    code: 'own',
  });
  assert.deepEqual(peer([false, true, false, false]), {
    uid: 501,
    pid: 812,
    code: 'bridge',
  });
  assert.deepEqual(peer([false, false, true, false]), {
    uid: 501,
    pid: 812,
    code: 'launcher',
  });
  assert.deepEqual(peer([false, false, false, true]), {
    uid: 501,
    pid: 812,
    code: 'shortcuts',
  });
  assert.equal(peer([false, false, false, false])?.code, 'unknown');
  // Two at once can only be a mistake in the requirements: trust none.
  for (const passes of [
    [true, true, false, false],
    [true, false, true, false],
    [false, true, true, false],
    [true, true, true, false],
    [false, false, true, true],
    [true, false, false, true],
  ]) {
    assert.equal(peer(passes)?.code, 'unknown', JSON.stringify(passes));
  }
  // A signature that doesn't hold is never ours, whatever else it says.
  assert.equal(peer([true, false, false, false], false)?.code, 'unknown');
  assert.equal(peer([false, true, false, false], null)?.code, 'unknown');
  assert.equal(peer([false, false, true, false], false)?.code, 'unknown');
  assert.equal(peer([false, false, true, false], 1)?.code, 'unknown');
});

test('code not recognised carries a note of why, for the log', () => {
  const found = (more: Record<string, unknown>) =>
    peerFrom({ uid: 501, pid: 812, pidversion: 3, ...more })?.note;
  assert.equal(
    found({
      valid: false,
      status: -67061,
      passes: [false, false, false, false],
    }),
    'its signature doesn’t hold, status -67061; signer not known',
  );
  assert.equal(
    found({
      valid: true,
      status: 0,
      team: TEAM,
      id: 'app.offlane.desktop',
      passes: [false, false, false, false],
    }),
    `it meets none of the requirements; signed as app.offlane.desktop by ${TEAM}`,
  );
  assert.equal(
    found({ valid: true, status: 0, passes: [true, true, false, false] }),
    'it meets more than one requirement; signer not known',
  );
  // What doesn't read as a team and an identifier isn't repeated.
  assert.equal(
    found({
      valid: true,
      status: 0,
      team: 'not a team',
      id: 'x"; rm',
      passes: [false, false, false, false],
    }),
    'it meets none of the requirements; signer not known',
  );
  // A peer that is recognised needs none.
  assert.equal(
    found({ valid: true, status: 0, passes: [true, false, false, false] }),
    undefined,
  );
});

test('a malformed answer about a peer is not read', () => {
  const bad: unknown[] = [
    null,
    undefined,
    true,
    { pid: 1, valid: true, passes: [true, false] },
    { uid: -1, pid: 1, valid: true, passes: [true, false] },
    { uid: 501, pid: 1.5, valid: true, passes: [true, false] },
    { uid: '501', pid: 1, valid: true, passes: [true, false] },
    { uid: 501, pid: 1, valid: true },
    { uid: 501, pid: 1, valid: true, passes: [true] },
    // Asked about four programs, an answer about three or five can't be
    // matched to them.
    { uid: 501, pid: 1, valid: true, passes: [false, true] },
    { uid: 501, pid: 1, valid: true, passes: [false, false, true] },
    {
      uid: 501,
      pid: 1,
      valid: true,
      passes: [false, false, false, true, false],
    },
    { uid: 501, pid: 1, valid: true, passes: ['true', false, false, false] },
    { uid: 501, pid: 1, valid: true, passes: [false, false, 1, false] },
    {
      uid: 501,
      pid: 1,
      valid: true,
      passes: { 0: true, 1: false, 2: false, 3: false, length: 4 },
    },
  ];
  for (const found of bad) {
    assert.equal(peerFrom(found), null, JSON.stringify(found));
  }
});

test('the descriptor is read from the socket’s handle and checked', () => {
  assert.equal(fdOf(socketWithFd(7)), 7);
  assert.equal(fdOf(socketWithFd(0)), 0);
  for (const fd of [-1, 1.5, '7', null, undefined, Number.NaN]) {
    assert.equal(fdOf(socketWithFd(fd)), null, String(fd));
  }
  assert.equal(fdOf({ _handle: null } as unknown as Socket), null);
  assert.equal(fdOf({} as unknown as Socket), null);
});

test('the check asks about the socket’s descriptor at once, with every requirement', async () => {
  const calls: Calls = { peerOf: [], checkSelf: [] };
  const verify = verifyPeerWith(
    fakeAddon(
      {
        peerOf: {
          uid: 501,
          pid: 9,
          valid: true,
          passes: [false, true, false, false],
        },
      },
      calls,
    ),
    ALL,
  );
  const pending = verify(socketWithFd(12));
  // Asked during the call, not after a turn of the event loop.
  assert.deepEqual(calls.peerOf, [[12, [OWN, BRIDGE, LAUNCHER, SHORTCUTS]]]);
  assert.deepEqual(await pending, { uid: 501, pid: 9, code: 'bridge' });
});

test('a socket with no descriptor is never looked up', async () => {
  const calls: Calls = { peerOf: [], checkSelf: [] };
  const verify = verifyPeerWith(fakeAddon({}, calls), ALL);
  assert.equal(await verify({} as unknown as Socket), null);
  assert.deepEqual(calls.peerOf, []);
});

test('the native check exists only for a core that is signed and passes its own requirement', async () => {
  const signed = { valid: true, team: TEAM, id: ID, status: 0 };
  const calls: Calls = { peerOf: [], checkSelf: [] };
  const verify = await nativeVerifyPeer(
    fakeAddon(
      {
        self: signed,
        checkSelf: true,
        peerOf: {
          uid: 501,
          pid: 5,
          valid: true,
          passes: [true, false, false, false],
        },
      },
      calls,
    ),
  );
  assert.ok(verify);
  assert.deepEqual(calls.checkSelf, [OWN]);
  assert.deepEqual(await verify(socketWithFd(3)), {
    uid: 501,
    pid: 5,
    code: 'own',
  });

  assert.equal(await nativeVerifyPeer(null), null);
  // Unsigned, as in development.
  assert.equal(
    await nativeVerifyPeer(fakeAddon({ self: null, checkSelf: true })),
    null,
  );
  // Ad hoc: a signature, but no team.
  assert.equal(
    await nativeVerifyPeer(
      fakeAddon({ self: { valid: true, id: ID }, checkSelf: true }),
    ),
    null,
  );
  // Its own code fails the requirement it would hold the app to.
  for (const checkSelf of [false, 'true', 1, null, undefined]) {
    assert.equal(
      await nativeVerifyPeer(fakeAddon({ self: signed, checkSelf })),
      null,
      String(checkSelf),
    );
  }
  // The addon failing is no reason to let anyone in.
  const failing: PeerAddon = {
    ...fakeAddon({}),
    self: () => Promise.reject(new Error('no')),
  };
  assert.equal(await nativeVerifyPeer(failing), null);
});

test('the addon loads only on a Mac, and only when it is the addon', () => {
  const complete = {
    peerOf: () => Promise.resolve(null),
    check: () => Promise.resolve(false),
    self: () => Promise.resolve(null),
    checkSelf: () => Promise.resolve(false),
  };
  let loaded = 0;
  const load = () => {
    loaded++;
    return complete;
  };
  assert.equal(loadPeerAddon('x.node', { platform: 'linux', load }), null);
  assert.equal(loaded, 0, 'not even tried off a Mac');
  assert.ok(loadPeerAddon('x.node', { platform: 'darwin', load }));

  const failing = () => {
    throw new Error('dlopen failed');
  };
  assert.equal(
    loadPeerAddon('x.node', { platform: 'darwin', load: failing }),
    null,
  );
  for (const odd of [
    null,
    'addon',
    {},
    { ...complete, checkSelf: undefined },
    { ...complete, peerOf: 'peerOf' },
  ]) {
    assert.equal(
      loadPeerAddon('x.node', { platform: 'darwin', load: () => odd }),
      null,
    );
  }
});

test('a throw from the addon becomes a rejection, so the gate refuses', async () => {
  const throwing = {
    peerOf: () => {
      throw new TypeError('Expected a socket.');
    },
    check: () => Promise.resolve(false),
    self: () => Promise.resolve(null),
    checkSelf: () => Promise.resolve(false),
  };
  const addon = loadPeerAddon('x.node', {
    platform: 'darwin',
    load: () => throwing,
  });
  assert.ok(addon);
  await assert.rejects(addon.peerOf(3));
  const verify = verifyPeerWith(addon, ALL);
  await assert.rejects(Promise.resolve(verify(socketWithFd(3))));
});

test('the addon sits in native/ beside the bundled core', () => {
  assert.equal(PEER_ADDON_FILE, 'peer_identity.node');
  assert.equal(
    peerAddonPath('/core'),
    path.join('/core', 'native', 'peer_identity.node'),
  );
});

test('the addon looks a peer up by its audit token, never its process id, and off the main thread', () => {
  const source = readFileSync(
    path.join(__dirname, '..', 'src', 'native', 'peer_identity.mm'),
    'utf8',
  );
  assert.match(source, /LOCAL_PEERTOKEN/);
  assert.match(source, /kSecGuestAttributeAudit/);
  assert.doesNotMatch(source, /kSecGuestAttributePid/);
  assert.doesNotMatch(source, /LOCAL_PEERPID|getpeereid/);
  assert.match(source, /napi_create_async_work/);
});
