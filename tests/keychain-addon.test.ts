// SPDX-License-Identifier: GPL-3.0-or-later
// The Keychain item addon itself, on a Mac, with the real data-protection
// keychain: an item made, read, kept and removed in a shared group, and the
// launcher's secret kept in it across starts. A program may reach only the
// groups its entitlements list, so the macOS job runs this under a copy of
// Node signed ad hoc with tests/fixtures/keychain/entitlements.plist, and
// says which group that is in OFFLANE_KEYCHAIN_GROUP. The addon is looked
// for where OFFLANE_KEYCHAIN_ADDON says, else in native-out/; anywhere else,
// or without the group, these tests are skipped.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { launcherSecretStore } from '../src/lifecycle/launcherSecret';
import {
  keychainItem,
  type KeychainAddon,
  loadKeychainAddon,
} from '../src/native/keychain';

const file =
  process.env.OFFLANE_KEYCHAIN_ADDON ??
  path.join(__dirname, '..', 'native-out', 'keychain_item.node');
const group = process.env.OFFLANE_KEYCHAIN_GROUP ?? '';
const skip =
  process.platform !== 'darwin'
    ? 'the addon runs only on a Mac'
    : !existsSync(file)
      ? 'the addon is not built (scripts/build-keychain-item.sh)'
      : !group
        ? 'no shared group this process is entitled to (OFFLANE_KEYCHAIN_GROUP)'
        : false;

// A service of this run's own, so a run never meets another's item.
const service = `app.offlane.test-${randomBytes(6).toString('hex')}`;
const account = 'launcher';
let addon: KeychainAddon | null = null;

before(() => {
  if (skip) return;
  addon = loadKeychainAddon(file);
});

after(async () => {
  if (!addon) return;
  for (const name of [account, 'store']) {
    await addon.remove(group, service, name).catch(() => {});
  }
});

const loaded = (): KeychainAddon => {
  assert.ok(addon, 'loadKeychainAddon gave null');
  return addon;
};

test(
  'makes, reads and removes one item in the shared group',
  { skip },
  async () => {
    const keychain = loaded();
    assert.equal(await keychain.read(group, service, account), null);
    const bytes = randomBytes(32);
    assert.equal(await keychain.add(group, service, account, bytes), true);
    // A second is never made over it: the first is kept.
    assert.equal(
      await keychain.add(group, service, account, randomBytes(32)),
      false,
    );
    assert.deepEqual(await keychain.read(group, service, account), bytes);
    assert.equal(await keychain.remove(group, service, account), true);
    assert.equal(await keychain.remove(group, service, account), false);
    assert.equal(await keychain.read(group, service, account), null);
  },
);

test(
  'the launcher’s secret is made once and kept across starts',
  { skip },
  async () => {
    const names = { group, service, account: 'store' };
    const first = launcherSecretStore(keychainItem(loaded(), names));
    await first.ensure();
    const made = Buffer.from(await first.get());
    assert.equal(made.length, 32);
    // A core started again reads the same item.
    const again = launcherSecretStore(keychainItem(loaded(), names));
    assert.deepEqual(Buffer.from(await again.get()), made);
    // Erasing Offlane's data puts a new one in its place.
    await again.replace();
    const fresh = Buffer.from(await again.get());
    assert.notDeepEqual(fresh, made);
    assert.deepEqual(await loaded().read(group, service, 'store'), fresh);
  },
);

test(
  'a group this program isn’t entitled to is refused',
  { skip },
  async () => {
    const other = 'OTHERTEAM0.app.offlane';
    await assert.rejects(
      loaded().add(other, service, account, randomBytes(32)),
      (error: Error & { status?: unknown }) => {
        assert.equal(typeof error.status, 'number');
        assert.doesNotMatch(error.message, /OTHERTEAM0|app\.offlane/);
        return true;
      },
    );
    await assert.rejects(loaded().read(other, service, account));
  },
);

test(
  'names and bytes that aren’t short and plain are refused before the Keychain',
  { skip },
  async () => {
    const keychain = loaded() as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    for (const bad of ['', 'a\0b', 'a b', 'x'.repeat(257), 'é', 3, null]) {
      await assert.rejects(keychain.read(bad, service, account), TypeError);
      await assert.rejects(keychain.read(group, bad, account), TypeError);
      await assert.rejects(keychain.remove(group, service, bad), TypeError);
    }
    for (const bytes of [Buffer.alloc(0), Buffer.alloc(1025), 'secret', null]) {
      await assert.rejects(
        keychain.add(group, service, account, bytes),
        TypeError,
      );
    }
  },
);
