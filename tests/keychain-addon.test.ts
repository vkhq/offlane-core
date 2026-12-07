// SPDX-License-Identifier: GPL-3.0-or-later
// The Keychain item addon itself, on a Mac, with the real Keychain.
//
// In the login keychain (OFFLANE_KEYCHAIN_LOGIN=1): an item made by this
// program, listing a second (OFFLANE_KEYCHAIN_READER, whose code passes
// OFFLANE_KEYCHAIN_READER_REQUIREMENT), is read by the second and refused to
// a third (OFFLANE_KEYCHAIN_STRANGER), with no one ever asked: every read
// fails rather than show a dialog, and a program that waits is taken as one
// that showed one. The launcher's secret is made once, kept and removed
// there. The macOS job runs this in a throwaway keychain it makes the
// default, with three copies of Node signed ad hoc under their own
// identifiers; macOS may still ask before a program signed ad hoc reads
// another's item, as it trusts a list only within one team, so there the
// second's read is noted, and it must succeed where the three are signed by
// one team (OFFLANE_KEYCHAIN_SIGNED=1), as on a Mac with a Developer ID.
//
// In a shared group (OFFLANE_KEYCHAIN_GROUP): a program may reach only the
// groups its entitlements list, and the Keychain trusts that list only from
// a program signed by a team and given a provisioning profile, so the macOS
// job checks only that a copy of Node signed ad hoc with
// tests/fixtures/keychain/entitlements.plist is refused the group.
//
// The addon is looked for where OFFLANE_KEYCHAIN_ADDON says, else in
// native-out/; anywhere else these tests are skipped.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';

import { launcherSecretStore } from '../src/lifecycle/launcherSecret';
import {
  keychainItem,
  type KeychainAddon,
  loadKeychainAddon,
  type TrustedApp,
} from '../src/native/keychain';

const file =
  process.env.OFFLANE_KEYCHAIN_ADDON ??
  path.join(__dirname, '..', 'native-out', 'keychain_item.node');
const skip =
  process.platform !== 'darwin'
    ? 'the addon runs only on a Mac'
    : !existsSync(file)
      ? 'the addon is not built (scripts/build-keychain-item.sh)'
      : false;

const signed = process.env.OFFLANE_KEYCHAIN_SIGNED === '1';
const group = process.env.OFFLANE_KEYCHAIN_GROUP ?? '';
const skipGroup =
  skip ||
  (!group && 'no shared group to try (OFFLANE_KEYCHAIN_GROUP)') ||
  (signed && 'this Node is signed by a team');

const reader = process.env.OFFLANE_KEYCHAIN_READER ?? '';
const readerRequirement = process.env.OFFLANE_KEYCHAIN_READER_REQUIREMENT ?? '';
const stranger = process.env.OFFLANE_KEYCHAIN_STRANGER ?? '';
const skipLogin =
  skip ||
  (process.env.OFFLANE_KEYCHAIN_LOGIN !== '1' &&
    'not asked to use the login keychain (OFFLANE_KEYCHAIN_LOGIN=1)') ||
  ((!reader || !readerRequirement || !stranger) &&
    'no second and third program (OFFLANE_KEYCHAIN_READER, _READER_REQUIREMENT, _STRANGER)');

// A service of this run's own, so a run never meets another's item.
const service = `app.offlane.test-${randomBytes(6).toString('hex')}`;
const account = 'launcher';
const TAG = 'core+launcher';
let addon: KeychainAddon | null = null;

before(() => {
  if (skip) return;
  addon = loadKeychainAddon(file);
});

after(async () => {
  if (!addon) return;
  for (const name of [account, 'store', 'refused']) {
    await addon.remove(null, service, name).catch(() => {});
    if (group) await addon.remove(group, service, name).catch(() => {});
  }
});

const loaded = (): KeychainAddon => {
  assert.ok(addon, 'loadKeychainAddon gave null');
  return addon;
};

const trustedReader = (): TrustedApp[] => [
  { path: reader, requirement: readerRequirement },
];

// What another program runs to read the item: the addon alone, in plain
// JavaScript, saying what it found as one line of JSON.
const READ_IN_ANOTHER = `
const [file, service, account] = process.argv.slice(1);
require(file).read(null, service, account).then(
  (bytes) => console.log(JSON.stringify({ bytes: bytes && bytes.toString('hex') })),
  (error) => console.log(JSON.stringify({ status: error.status ?? null })),
);`;

type Read = { bytes?: string | null; status?: number | null; asked?: true };

/** Reads the item from another program. One that doesn't answer in time
 *  is taken as one the Keychain asked the person about (it is stopped,
 *  which takes the dialog away): `asked`. */
const readFrom = (program: string, name: string): Promise<Read> =>
  new Promise((resolve, reject) => {
    execFile(
      program,
      ['-e', READ_IN_ANOTHER, file, service, name],
      { timeout: 30_000 },
      (error, stdout) => {
        if (error?.killed) {
          resolve({ asked: true });
          return;
        }
        if (error) {
          reject(
            new Error(`${path.basename(program)} failed: ${error.message}`),
          );
          return;
        }
        resolve(JSON.parse(stdout.trim()) as Read);
      },
    );
  });

test(
  'an item made by one program listing a second is read by the second without asking, and never given to a third',
  { skip: skipLogin },
  async (t) => {
    const keychain = loaded();
    assert.equal(await keychain.read(null, service, account), null);
    assert.equal(await keychain.tagOf(service, account), null);
    const bytes = randomBytes(32);
    assert.equal(
      await keychain.add(null, service, account, bytes, trustedReader(), TAG),
      true,
    );
    // A second is never made over it: the first is kept.
    assert.equal(
      await keychain.add(
        null,
        service,
        account,
        randomBytes(32),
        trustedReader(),
        TAG,
      ),
      false,
    );
    // The program that made it reads it, and its tag, without being asked.
    assert.deepEqual(await keychain.read(null, service, account), bytes);
    assert.equal(await keychain.tagOf(service, account), TAG);

    const second = await readFrom(reader, account);
    t.diagnostic(
      `the listed program: ${JSON.stringify(second.status ?? 'read it')}`,
    );
    // The listed program is never asked.
    assert.equal(second.asked, undefined, 'the listed program was asked');
    if (signed || second.bytes) {
      assert.equal(second.bytes, bytes.toString('hex'));
    } else {
      // Signed ad hoc, it may be refused; never given other bytes.
      assert.equal(typeof second.status, 'number');
    }

    // A program not listed is never given it. macOS may refuse it, or ask
    // the person, as for any item in the login keychain: either way it gets
    // nothing unless the person allows it.
    const third = await readFrom(stranger, account);
    t.diagnostic(
      third.asked
        ? 'the program not listed: the person would have been asked'
        : `the program not listed: refused with ${String(third.status)}`,
    );
    assert.equal(third.bytes, undefined);
    if (!third.asked) assert.equal(typeof third.status, 'number');

    assert.equal(await keychain.remove(null, service, account), true);
    assert.equal(await keychain.remove(null, service, account), false);
    assert.equal(await keychain.read(null, service, account), null);
    assert.equal(await keychain.tagOf(service, account), null);
  },
);

test(
  'a program whose code fails its requirement is never trusted',
  { skip: skipLogin },
  async () => {
    // The stranger, offered as the reader: its code doesn't pass the
    // reader's requirement, so no item is made at all.
    await assert.rejects(
      loaded().add(
        null,
        service,
        'refused',
        randomBytes(32),
        [{ path: stranger, requirement: readerRequirement }],
        TAG,
      ),
      (error: Error & { status?: unknown; code?: unknown }) => {
        assert.equal(typeof error.status, 'number');
        assert.equal(error.code, error.status);
        assert.doesNotMatch(error.message, /\/|identifier/);
        return true;
      },
    );
    assert.equal(await loaded().read(null, service, 'refused'), null);
  },
);

test(
  'the launcher’s secret is made once, kept across starts and removed with Offlane’s data',
  { skip: skipLogin },
  async () => {
    const names = {
      place: { login: { trusted: trustedReader(), tag: TAG } },
      service,
      account: 'store',
    };
    const first = launcherSecretStore(keychainItem(loaded(), names));
    await first.ensure();
    const made = Buffer.from(await first.get());
    assert.equal(made.length, 32);
    // A core started again reads the same item.
    const again = launcherSecretStore(keychainItem(loaded(), names));
    assert.deepEqual(Buffer.from(await again.get()), made);
    // Erasing Offlane's data removes it and puts a new one in its place.
    await again.replace();
    const fresh = Buffer.from(await again.get());
    assert.notDeepEqual(fresh, made);
    assert.deepEqual(await loaded().read(null, service, 'store'), fresh);
    // One made for the core alone doesn't fit and is made again.
    const alone = launcherSecretStore(
      keychainItem(loaded(), {
        ...names,
        place: { login: { trusted: [], tag: 'core' } },
      }),
    );
    assert.notDeepEqual(Buffer.from(await alone.get()), fresh);
    assert.equal(await loaded().tagOf(service, 'store'), 'core');
  },
);

test(
  'what isn’t short and plain is refused before the Keychain',
  { skip },
  async () => {
    const keychain = loaded() as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    const bytes = randomBytes(32);
    const app = { path: '/Applications/X.app', requirement: 'identifier "x"' };
    for (const bad of ['', 'a\0b', 'a b', 'x'.repeat(257), 'é', 3, undefined]) {
      await assert.rejects(keychain.read(bad, service, account), TypeError);
      await assert.rejects(keychain.read(null, bad, account), TypeError);
      await assert.rejects(keychain.remove(null, service, bad), TypeError);
      await assert.rejects(keychain.tagOf(bad, account), TypeError);
      await assert.rejects(
        keychain.add(null, service, account, bytes, [app], bad),
        TypeError,
      );
    }
    for (const data of [Buffer.alloc(0), Buffer.alloc(1025), 'secret', null]) {
      await assert.rejects(
        keychain.add(null, service, account, data, [app], TAG),
        TypeError,
      );
    }
    // The login keychain needs whom to trust and a tag; a group takes
    // neither, as its entitlements decide.
    await assert.rejects(
      keychain.add(null, service, account, bytes),
      TypeError,
    );
    await assert.rejects(
      keychain.add('G', service, account, bytes, [app], TAG),
      TypeError,
    );
    for (const trusted of [
      'x',
      [{ path: 'Applications/X.app', requirement: 'identifier "x"' }],
      [{ path: '/X\nY.app', requirement: 'identifier "x"' }],
      [{ path: '/X.app', requirement: 'identifier "é"' }],
      [{ path: '/X.app' }],
      [null],
      Array.from({ length: 5 }, () => app),
    ]) {
      await assert.rejects(
        keychain.add(null, service, account, bytes, trusted, TAG),
        TypeError,
      );
    }
  },
);

/** Expects a refusal from the Keychain itself, and notes its status. */
const keychainRefuses = async (
  t: TestContext,
  what: string,
  call: Promise<unknown>,
) => {
  await assert.rejects(
    call,
    (error: Error & { status?: unknown; code?: unknown }) => {
      assert.equal(typeof error.status, 'number', what);
      assert.equal(error.code, error.status, what);
      assert.doesNotMatch(error.message, /app\.offlane|TEAM/);
      t.diagnostic(`${what}: refused with status ${String(error.status)}`);
      return true;
    },
  );
};

test(
  'a program signed ad hoc is refused even the group it lists',
  { skip: skipGroup },
  async (t) => {
    // Its entitlements name the group, but no team vouches for them: the
    // item can be neither made nor read.
    await keychainRefuses(
      t,
      'add',
      loaded().add(group, service, account, randomBytes(32)),
    );
    await keychainRefuses(t, 'read', loaded().read(group, service, account));
  },
);

test(
  'a group this program isn’t entitled to is refused',
  { skip: skipGroup },
  async () => {
    const other = 'OTHERTEAM0.app.offlane';
    await assert.rejects(
      loaded().add(other, service, account, randomBytes(32)),
      (error: Error & { status?: unknown; code?: unknown }) => {
        assert.equal(typeof error.status, 'number');
        assert.equal(error.code, error.status);
        assert.doesNotMatch(error.message, /OTHERTEAM0|app\.offlane/);
        return true;
      },
    );
    await assert.rejects(loaded().read(other, service, account));
  },
);
