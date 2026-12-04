// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's own secret: made once by a packaged core and kept in one
// item of the login keychain trusting the core and the launcher inside the
// app, read back across restarts, made again when the launcher comes later,
// replaced when Offlane's data is erased, and never looked for by a core run
// from a checkout. The Keychain is faked here; the real item is made and
// read by the macOS job's test of the addon (keychain-addon.test.ts).

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

import {
  KEEP_IN_SHARED_GROUP,
  LAUNCHER_SECRET_ACCOUNT,
  LAUNCHER_SECRET_SERVICE,
  launcherInApp,
  launcherSecretStore,
  openLauncherSecret,
  placeFor,
  TRUSTS_CORE,
  TRUSTS_CORE_AND_LAUNCHER,
} from '../src/lifecycle/launcherSecret';
import {
  KEYCHAIN_ADDON_FILE,
  keychainItem,
  type KeychainAddon,
  type KeychainItem,
  loadKeychainAddon,
  sharedGroupFor,
  type TrustedApp,
} from '../src/native/keychain';
import { PEER_ADDON_FILE, requirementsFor } from '../src/native/peer';

/** A Keychain of one item, kept between stores as the real one is between
 *  starts of the core, which counts what it is asked. */
function fakeKeychain() {
  const asked = { read: 0, add: 0, remove: 0 };
  const keychain = {
    asked,
    item: null as Buffer | null,
    /** Whether the item there was made for the programs it must trust now. */
    fitting: true,
    fail: null as Error | null,
    /** Something else makes the item between looking and making. */
    raceWith: null as Buffer | null,
    open(): KeychainItem {
      return {
        read: async () => {
          asked.read += 1;
          if (keychain.fail) throw keychain.fail;
          return keychain.item && Buffer.from(keychain.item);
        },
        add: async (bytes) => {
          asked.add += 1;
          if (keychain.fail) throw keychain.fail;
          if (keychain.raceWith) {
            keychain.item = keychain.raceWith;
            keychain.raceWith = null;
          }
          if (keychain.item) return false;
          keychain.item = Buffer.from(bytes);
          return true;
        },
        remove: async () => {
          asked.remove += 1;
          if (keychain.fail) throw keychain.fail;
          const had = keychain.item !== null;
          keychain.item = null;
          keychain.fitting = true;
          return had;
        },
        fits: async () => {
          if (keychain.fail) throw keychain.fail;
          return keychain.item === null || keychain.fitting;
        },
      };
    },
  };
  return keychain;
}

test('the secret is made once, 32 random bytes, and kept across restarts', async () => {
  const keychain = fakeKeychain();
  const first = launcherSecretStore(keychain.open());
  await first.ensure();
  const made = keychain.item;
  assert.ok(made);
  assert.equal(made.length, 32);
  assert.equal(keychain.asked.add, 1);
  // Asked again, it is the same, and the Keychain isn't asked again.
  assert.deepEqual(Buffer.from(await first.get()), made);
  await first.ensure();
  assert.equal(keychain.asked.read, 1);

  // A core started again finds the same item and makes none.
  const again = launcherSecretStore(keychain.open());
  await again.ensure();
  assert.deepEqual(Buffer.from(await again.get()), made);
  assert.equal(keychain.asked.add, 1);
  assert.equal(keychain.asked.remove, 0);
});

test('two asking at once share one look at the Keychain', async () => {
  const keychain = fakeKeychain();
  const store = launcherSecretStore(keychain.open());
  const [a, , b] = await Promise.all([
    store.get(),
    store.ensure(),
    store.get(),
  ]);
  assert.deepEqual(a, b);
  assert.equal(keychain.asked.read, 1);
  assert.equal(keychain.asked.add, 1);
});

test('an item made elsewhere at the same moment is the one kept', async () => {
  const keychain = fakeKeychain();
  const theirs = randomBytes(32);
  keychain.raceWith = theirs;
  const store = launcherSecretStore(keychain.open());
  assert.deepEqual(Buffer.from(await store.get()), theirs);
  assert.deepEqual(keychain.item, theirs);
});

test('an item that isn’t 32 bytes is replaced, and the launcher’s secret is never short', async () => {
  for (const held of [Buffer.alloc(0), randomBytes(16), randomBytes(64)]) {
    const keychain = fakeKeychain();
    keychain.item = held;
    const lines: string[] = [];
    const store = launcherSecretStore(keychain.open(), (line) =>
      lines.push(line),
    );
    const secret = await store.get();
    assert.equal(secret.length, 32);
    assert.equal(keychain.item?.length, 32);
    assert.equal(keychain.asked.remove, 1);
    assert.ok(lines.length > 0);
    // What the log says holds nothing of either secret.
    for (const line of lines) {
      assert.ok(!line.includes(Buffer.from(secret).toString('hex')));
      if (held.length > 0) assert.ok(!line.includes(held.toString('hex')));
    }
  }
});

test('an item kept for other programs is made again, and the log holds no secret', async () => {
  const keychain = fakeKeychain();
  const old = randomBytes(32);
  keychain.item = old;
  keychain.fitting = false;
  const lines: string[] = [];
  const store = launcherSecretStore(keychain.open(), (line) =>
    lines.push(line),
  );
  const secret = Buffer.from(await store.get());
  assert.equal(secret.length, 32);
  assert.notDeepEqual(secret, old);
  assert.deepEqual(keychain.item, secret);
  assert.equal(keychain.asked.remove, 1);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(old.toString('hex')));
  assert.ok(!lines[0].includes(secret.toString('hex')));
  // It fits from then on, so a core started again keeps it.
  const again = launcherSecretStore(keychain.open());
  assert.deepEqual(Buffer.from(await again.get()), secret);
  assert.equal(keychain.asked.remove, 1);
});

test('a Keychain that can’t be reached makes nothing, and is asked again next time', async () => {
  const keychain = fakeKeychain();
  const kept = randomBytes(32);
  keychain.item = kept;
  keychain.fail = new Error('The Keychain is locked.');
  const store = launcherSecretStore(keychain.open());
  await assert.rejects(store.get());
  await assert.rejects(store.ensure());
  // It never took the failure for "no item" and made a new one.
  assert.equal(keychain.asked.add, 0);
  assert.deepEqual(keychain.item, kept);
  keychain.fail = null;
  assert.deepEqual(Buffer.from(await store.get()), kept);
});

test('one made but not read back is refused, not let through as a guess', async () => {
  const keychain = fakeKeychain();
  // Another made an item too short to use between looking and making.
  keychain.raceWith = randomBytes(8);
  const store = launcherSecretStore(keychain.open());
  await assert.rejects(store.get());
});

test('erasing Offlane’s data removes the item and makes a new one in its place', async () => {
  const keychain = fakeKeychain();
  const store = launcherSecretStore(keychain.open());
  const old = Buffer.from(await store.get());
  await store.replace();
  assert.equal(keychain.asked.remove, 1);
  const fresh = Buffer.from(await store.get());
  assert.equal(fresh.length, 32);
  assert.notDeepEqual(fresh, old);
  assert.deepEqual(keychain.item, fresh);
  // A core started afterwards reads the new one.
  const again = launcherSecretStore(keychain.open());
  assert.deepEqual(Buffer.from(await again.get()), fresh);
});

test('the old secret is never given while it is being replaced', async () => {
  const keychain = fakeKeychain();
  const store = launcherSecretStore(keychain.open());
  const old = Buffer.from(await store.get());
  const replacing = store.replace();
  const during = Buffer.from(await store.get());
  await replacing;
  assert.notDeepEqual(during, old);
});

test('a replacement that fails is forgotten, and the Keychain is asked again', async () => {
  const keychain = fakeKeychain();
  const store = launcherSecretStore(keychain.open());
  await store.get();
  keychain.fail = new Error('The Keychain is locked.');
  await assert.rejects(store.replace());
  await assert.rejects(store.get());
  keychain.fail = null;
  assert.equal((await store.get()).length, 32);
});

// --- Finding the item -------------------------------------------------------

/** An addon that keeps items by their place and names, as the Keychain
 *  does, with the programs and tag each login item was made with. */
function fakeAddon() {
  type Kept = { bytes: Buffer; trusted?: TrustedApp[]; tag?: string };
  const items = new Map<string, Kept>();
  const seen: (string | null)[][] = [];
  const key = (...names: (string | null)[]) => {
    seen.push(names);
    return names.map((name) => name ?? '<login>').join('\n');
  };
  const addon: KeychainAddon = {
    read: async (g, s, a) => items.get(key(g, s, a))?.bytes ?? null,
    add: async (g, s, a, bytes, trusted, tag) => {
      const k = key(g, s, a);
      if (items.has(k)) return false;
      items.set(k, { bytes: Buffer.from(bytes), trusted, tag });
      return true;
    },
    remove: async (g, s, a) => items.delete(key(g, s, a)),
    tagOf: async (s, a) => {
      const kept = items.get(key(null, s, a));
      return kept ? (kept.tag ?? '') : null;
    },
  };
  return { addon, items, seen };
}

const SIGNED = {
  valid: true,
  status: 0,
  team: 'TEAMID0001',
  id: 'app.offlane.desktop',
};

/** Loads the fake addons by their file names, and counts what is loaded. */
function loader(found: { keychain?: unknown; peer?: unknown }) {
  const loaded: string[] = [];
  const load = (file: string) => {
    loaded.push(file);
    if (file.endsWith(KEYCHAIN_ADDON_FILE)) {
      if (found.keychain === undefined) throw new Error('missing');
      return found.keychain;
    }
    if (file.endsWith(PEER_ADDON_FILE)) {
      if (found.peer === undefined) throw new Error('missing');
      return found.peer;
    }
    throw new Error('unexpected');
  };
  return { load, loaded };
}

const peerAddon = (self: unknown) => ({
  peerOf: async () => null,
  check: async () => false,
  self: async () => self,
  checkSelf: async () => true,
});

const APP = '/Applications/Offlane.app';
const LAUNCHER = `${APP}/Contents/Library/LoginItems/Offlane Launcher.app`;

/** Opens the secret as a packaged core run by Offlane's binary would. */
const openPackaged = (
  load: (file: string) => unknown,
  more: { launcher?: boolean; sharedGroup?: boolean; log?: string[] } = {},
) =>
  openLauncherSecret({
    packaged: true,
    coreDir: '/core',
    platform: 'darwin',
    load,
    execPath: `${APP}/Contents/MacOS/Offlane`,
    isDirectory: (folder) => more.launcher !== false && folder === LAUNCHER,
    sharedGroup: more.sharedGroup,
    log: more.log && ((line) => more.log?.push(line)),
  });

test('a packaged core keeps the secret in the login keychain, trusting the launcher in the app', async () => {
  const { addon, items, seen } = fakeAddon();
  const { load } = loader({ keychain: addon, peer: peerAddon(SIGNED) });
  const store = await openPackaged(load);
  assert.ok(store);
  await store.ensure();
  assert.deepEqual(seen[0], [
    null,
    LAUNCHER_SECRET_SERVICE,
    LAUNCHER_SECRET_ACCOUNT,
  ]);
  assert.equal(items.size, 1);
  const [kept] = items.values();
  assert.equal(kept.bytes.length, 32);
  assert.equal(kept.tag, TRUSTS_CORE_AND_LAUNCHER);
  // The launcher is trusted only once its code passes the launcher's own
  // requirement, made from the core's team; the core itself is the caller.
  assert.deepEqual(kept.trusted, [
    { path: LAUNCHER, requirement: requirementsFor(SIGNED).launcher },
  ]);
  assert.match(kept.trusted?.[0].requirement ?? '', /"TEAMID0001"/);
  assert.match(
    kept.trusted?.[0].requirement ?? '',
    /identifier "app\.offlane\.launcher"/,
  );
});

test('another team’s build trusts only a launcher signed by that team', async () => {
  const { addon, items } = fakeAddon();
  const other = { ...SIGNED, team: 'ABCDE12345' };
  const { load } = loader({ keychain: addon, peer: peerAddon(other) });
  await (await openPackaged(load))?.ensure();
  const [kept] = items.values();
  assert.match(kept.trusted?.[0].requirement ?? '', /"ABCDE12345"/);
  assert.doesNotMatch(kept.trusted?.[0].requirement ?? '', /TEAMID0001/);
});

test('without the launcher in the app, the item trusts the core alone, and is made again once it comes', async () => {
  const { addon, items } = fakeAddon();
  const { load } = loader({ keychain: addon, peer: peerAddon(SIGNED) });
  const lines: string[] = [];
  const before = await openPackaged(load, { launcher: false, log: lines });
  assert.ok(before);
  const alone = Buffer.from(await before.get());
  let [kept] = items.values();
  assert.deepEqual(kept.trusted, []);
  assert.equal(kept.tag, TRUSTS_CORE);
  assert.equal(lines.length, 1);
  // Started again without it, the same item is kept.
  const still = await openPackaged(load, { launcher: false });
  assert.deepEqual(Buffer.from((await still?.get()) ?? []), alone);
  // An update brings the launcher: the item is made again to trust it.
  const after = await openPackaged(load);
  const both = Buffer.from((await after?.get()) ?? []);
  assert.equal(both.length, 32);
  assert.notDeepEqual(both, alone);
  assert.equal(items.size, 1);
  [kept] = items.values();
  assert.equal(kept.tag, TRUSTS_CORE_AND_LAUNCHER);
  assert.equal(kept.trusted?.length, 1);
});

test('the shared group is off, and when turned on keeps the item in the core’s team’s group', async () => {
  assert.equal(KEEP_IN_SHARED_GROUP, false);
  const { addon, items, seen } = fakeAddon();
  const { load } = loader({ keychain: addon, peer: peerAddon(SIGNED) });
  const store = await openPackaged(load, { sharedGroup: true });
  await store?.ensure();
  assert.equal(seen[0][0], 'TEAMID0001.app.offlane');
  const [kept] = items.values();
  // A group names no programs, so none are listed and nothing is tagged.
  assert.equal(kept.trusted, undefined);
  assert.equal(kept.tag, undefined);
  assert.deepEqual(placeFor(SIGNED, LAUNCHER, true), {
    group: 'TEAMID0001.app.offlane',
  });
});

test('the launcher is looked for only inside the app that runs the core', () => {
  const seen: string[] = [];
  const there = (folder: string) => {
    seen.push(folder);
    return true;
  };
  assert.equal(launcherInApp(`${APP}/Contents/MacOS/Offlane`, there), LAUNCHER);
  assert.deepEqual(seen, [LAUNCHER]);
  // Not in the app: nothing is trusted but the core.
  assert.equal(
    launcherInApp(`${APP}/Contents/MacOS/Offlane`, () => false),
    null,
  );
  // A core not run from an app's bundle never looks anywhere.
  seen.length = 0;
  for (const execPath of [
    '/usr/local/bin/node',
    'Offlane.app/Contents/MacOS/Offlane',
    '/Applications/Offlane/Contents/MacOS/Offlane',
    `${APP}/Contents/Resources/Offlane`,
    `${APP}/MacOS/Offlane`,
  ]) {
    assert.equal(launcherInApp(execPath, there), null, execPath);
  }
  assert.deepEqual(seen, []);
});

test('on Linux, unpackaged or unsigned, no Keychain is looked for and the launcher has no secret', async () => {
  const { addon } = fakeAddon();
  // A core run from a checkout never even loads the addon, on any system.
  for (const platform of ['darwin', 'linux'] as const) {
    const { load, loaded } = loader({
      keychain: addon,
      peer: peerAddon(SIGNED),
    });
    assert.equal(
      await openLauncherSecret({
        packaged: false,
        coreDir: '/c',
        platform,
        load,
      }),
      null,
    );
    assert.deepEqual(loaded, []);
  }
  // Off a Mac, a packaged core finds no addon to load.
  const linux = loader({ keychain: addon, peer: peerAddon(SIGNED) });
  assert.equal(
    await openLauncherSecret({
      packaged: true,
      coreDir: '/c',
      platform: 'linux',
      load: linux.load,
    }),
    null,
  );
  assert.deepEqual(linux.loaded, []);
  // On a Mac: no addon built, no peer addon, or a core signed ad hoc, by
  // no team, or with a signature that doesn't hold.
  const cases: { keychain?: unknown; peer?: unknown }[] = [
    { peer: peerAddon(SIGNED) },
    { keychain: addon },
    { keychain: { read: () => null }, peer: peerAddon(SIGNED) },
    {
      keychain: addon,
      peer: peerAddon({ valid: true, status: 0, id: 'node' }),
    },
    { keychain: addon, peer: peerAddon({ ...SIGNED, valid: false }) },
    { keychain: addon, peer: peerAddon(null) },
    {
      keychain: addon,
      peer: {
        ...peerAddon(SIGNED),
        self: () => {
          throw new Error('no');
        },
      },
    },
  ];
  for (const found of cases) {
    const lines: string[] = [];
    const { load } = loader(found);
    assert.equal(
      await openLauncherSecret({
        packaged: true,
        coreDir: '/c',
        platform: 'darwin',
        load,
        log: (line) => lines.push(line),
      }),
      null,
    );
    assert.equal(lines.length, 1);
  }
});

test('the addon is loaded only on a Mac, and only if it is the addon', () => {
  const addon = {
    read: () => null,
    add: () => true,
    remove: () => true,
    tagOf: () => null,
  };
  assert.equal(
    loadKeychainAddon('x.node', { platform: 'linux', load: () => addon }),
    null,
  );
  assert.ok(
    loadKeychainAddon('x.node', { platform: 'darwin', load: () => addon }),
  );
  const { tagOf: _, ...withoutTag } = addon;
  for (const loaded of [null, 3, {}, { ...addon, remove: 1 }, withoutTag]) {
    assert.equal(
      loadKeychainAddon('x.node', { platform: 'darwin', load: () => loaded }),
      null,
    );
  }
  assert.equal(
    loadKeychainAddon('x.node', {
      platform: 'darwin',
      load: () => {
        throw new Error('wrong architecture');
      },
    }),
    null,
  );
});

test('the group is only ever a team id and the shared name', () => {
  assert.equal(sharedGroupFor('TEAMID0001'), 'TEAMID0001.app.offlane');
  for (const team of [
    '',
    'jxn3bbvv75',
    'JXN3BBVV7',
    'TEAMID00015',
    'TEAMID0001.evil',
    'JXN3BBVV7*',
  ]) {
    assert.throws(() => sharedGroupFor(team), team);
  }
});

test('an answer from the addon of the wrong kind is never read as no item', async () => {
  const names = {
    place: { login: { trusted: [], tag: TRUSTS_CORE } },
    service: 'S',
    account: 'A',
  };
  const odd = keychainItem(
    {
      read: async () => 'secret',
      add: async () => 1,
      remove: async () => undefined,
      tagOf: async () => 7,
    },
    names,
  );
  await assert.rejects(odd.read());
  await assert.rejects(odd.add(randomBytes(32)));
  await assert.rejects(odd.remove());
  await assert.rejects(odd.fits());
  // A throw on the calling thread comes back as a rejection.
  const throwing = loadKeychainAddon('x.node', {
    platform: 'darwin',
    load: () => ({
      read: () => {
        throw new TypeError('Expected a place, a service and an account.');
      },
      add: () => true,
      remove: () => true,
      tagOf: () => null,
    }),
  });
  assert.ok(throwing);
  await assert.rejects(throwing.read(null, 'S', 'A'), TypeError);
});

test('an item says it fits only by the tag it was made with', async () => {
  const { addon } = fakeAddon();
  const place = (tag: string) => ({
    place: { login: { trusted: [], tag } },
    service: 'S',
    account: 'A',
  });
  const core = keychainItem(addon, place(TRUSTS_CORE));
  // No item: nothing to make again.
  assert.equal(await core.fits(), true);
  await core.add(randomBytes(32));
  assert.equal(await core.fits(), true);
  assert.equal(
    await keychainItem(addon, place(TRUSTS_CORE_AND_LAUNCHER)).fits(),
    false,
  );
  // An item in a group is never asked for a tag.
  const grouped = keychainItem(
    { ...addon, tagOf: async () => assert.fail('asked for a tag') },
    { place: { group: 'G' }, service: 'S', account: 'A' },
  );
  assert.equal(await grouped.fits(), true);
});
