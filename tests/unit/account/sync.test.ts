// SPDX-License-Identifier: GPL-3.0-or-later
// The account's profile, entitlements and device entry against a fake of
// the document service and a clock the tests run themselves: nothing here
// touches the network or waits for real time. The token is a made-up
// string, odd enough that finding it in a file can't be chance.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { AccountState } from '../../../shared/account/api';
import { createAccountService } from '../../../src/account';
import { CLOUD_PROJECTS } from '../../../src/account/cloud';
import {
  AccountRestError,
  type FirebaseRestConfig,
  FIRESTORE_BASE,
  IDENTITY_BASE,
  type RestFetch,
  TOKEN_BASE,
} from '../../../src/account/firebaseRest';
import type {
  SessionSealer,
  SessionTimers,
} from '../../../src/account/session';
import {
  AccountSync,
  allows,
  DEVICE_FIELDS,
  deviceInfo,
  deviceWrites,
  dueOnWake,
  FREE,
  isDeviceId,
  newDeviceId,
  parseEntitlements,
  parseKept,
  parseProfile,
  SYNC_EVERY_MS,
  SYNC_FILE,
  SYNC_RETRY_MS,
  tryOtherWrite,
  WAKE_GAP_MS,
} from '../../../src/account/sync';

const ID = 'id-token-Kp3.made-up.for-tests';
const UID = 'uidOne';
const OTHER = 'uidTwo';
const START = 1_800_000_000_000;
const DOCUMENTS = `${FIRESTORE_BASE}/projects/demo-project/databases/(default)/documents`;
const NAME = 'projects/demo-project/databases/(default)/documents';
const DEVICE = {
  os: 'macOS 15.4.1',
  arch: 'arm64',
  appVersion: '1.2.3',
  coreVersion: '1.7.0',
};
const DEVICE_TYPED = {
  os: { stringValue: 'macOS 15.4.1' },
  arch: { stringValue: 'arm64' },
  appVersion: { stringValue: '1.2.3' },
  coreVersion: { stringValue: '1.7.0' },
};

/** A clock and timers that move only when a test says so. */
function fakeClock() {
  let now = START;
  let next = 1;
  const waiting = new Map<number, { at: number; fn: () => void }>();
  const timers: SessionTimers = {
    set: (fn, ms) => {
      waiting.set(next, { at: now + ms, fn });
      return next++;
    },
    clear: (timer) => void waiting.delete(timer as number),
  };
  return {
    now: () => now,
    timers,
    count: () => waiting.size,
    /** Moves the clock on without running a timer, as sleep does. */
    jump(ms: number) {
      now += ms;
    },
    due: () => Math.min(...[...waiting.values()].map((t) => t.at)) - now,
    /** Moves the clock to the soonest timer and runs it. */
    fire() {
      const first = [...waiting.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      assert.ok(first, 'a timer is waiting');
      waiting.delete(first[0]);
      now = first[1].at;
      first[1].fn();
    },
  };
}

type Answer = { status: number; body: unknown } | 'down';

const missing: Answer = {
  status: 404,
  body: { error: { code: 404, message: 'No document.', status: 'NOT_FOUND' } },
};
const refused = (status: number, word: string): Answer => ({
  status,
  body: { error: { code: status, message: 'A sentence.', status: word } },
});
const found = (fields: unknown): Answer => ({ status: 200, body: { fields } });

type Write = {
  update: { name: string; fields: Record<string, unknown> };
  updateMask: { fieldPaths: string[] };
  updateTransforms: { fieldPath: string; setToServerValue: string }[];
  currentDocument: { exists: boolean };
};

/** A document service whose answers a test sets, and which keeps what it
 *  was asked. */
function fakeService() {
  const service = {
    calls: [] as {
      method: string;
      url: string;
      headers: Record<string, string>;
      body: string;
    }[],
    profile: found({
      email: { stringValue: 'person@example.com' },
      name: { stringValue: 'A Person' },
      plan: { stringValue: 'free' },
    }) as Answer,
    entitlements: missing as Answer,
    /** Answers to device writes, in turn; then all go through. */
    commits: [] as Answer[],
    /** Held answers, for a test that acts while a request is under way. */
    gate: null as Promise<void> | null,
    reads: () => service.calls.filter((c) => c.method === 'GET'),
    writes: (): Write[] =>
      service.calls
        .filter((c) => c.url.endsWith(':commit'))
        .map((c) => {
          const { writes } = JSON.parse(c.body) as { writes: Write[] };
          assert.equal(writes.length, 1);
          return writes[0];
        }),
  };
  const fetch: RestFetch = async (url, init) => {
    service.calls.push({
      method: init.method,
      url,
      headers: init.headers,
      body: init.body ?? '',
    });
    if (service.gate) await service.gate;
    const answer: Answer = url.endsWith(':commit')
      ? (service.commits.shift() ?? {
          status: 200,
          body: { writeResults: [{}] },
        })
      : url.includes('/entitlements/')
        ? service.entitlements
        : service.profile;
    if (answer === 'down') throw new Error(`network down on the way to ${url}`);
    return {
      ok: answer.status < 300,
      status: answer.status,
      text: async () => JSON.stringify(answer.body),
    };
  };
  const config: FirebaseRestConfig = {
    fetch,
    apiKey: 'test-web-key',
    projectId: 'demo-project',
    identityBase: IDENTITY_BASE,
    tokenBase: TOKEN_BASE,
    firestoreBase: FIRESTORE_BASE,
  };
  return { service, config };
}

let dir = '';
beforeEach(async () => {
  // realpath, as the temporary folder is reached through a link on macOS.
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-sync-')));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setUp() {
  const clock = fakeClock();
  const { service, config } = fakeService();
  const world = {
    who: UID as string | null,
    device: DEVICE as unknown,
    token: (async () => ID) as () => Promise<string>,
  };
  let ids = 0;
  const make = () =>
    new AccountSync({
      dir,
      rest: config,
      who: () => world.who,
      idToken: () => world.token(),
      device: () => world.device,
      now: clock.now,
      timers: clock.timers,
      // Each id made is different, and known.
      random: (size) => Buffer.alloc(size, (ids += 1)),
    });
  return { clock, service, world, make, sync: make() };
}

const file = () => path.join(dir, SYNC_FILE);
const kept = async () => parseKept(await readFile(file(), 'utf8'));

describe('what a plan allows', () => {
  test('everything, for every plan and with none', () => {
    for (const feature of ['anything', 'batch', '', 'not-a-feature']) {
      assert.equal(allows(FREE, feature), true);
      assert.equal(
        allows({ plan: 'free', features: ['other'], validUntil: 1 }, feature),
        true,
      );
    }
  });

  test('no entitlements document is the free plan', () => {
    assert.deepEqual(parseEntitlements(null), {
      plan: 'free',
      features: [],
      validUntil: null,
    });
  });

  test('a document’s features and end are read, and anything odd is left out', () => {
    assert.deepEqual(
      parseEntitlements({
        plan: 'free',
        features: ['batch', 7, '', 'x'.repeat(101), 'export'],
        validUntil: new Date(START),
        updatedAt: new Date(START),
      }),
      { plan: 'free', features: ['batch', 'export'], validUntil: START },
    );
    assert.deepEqual(
      parseEntitlements({
        plan: 'everything',
        features: 'all',
        validUntil: 'never',
      }),
      FREE,
    );
  });

  test('a profile’s name and email are read, and nothing else', () => {
    assert.equal(parseProfile(null), null);
    assert.deepEqual(
      parseProfile({
        email: 'person@example.com',
        name: 'A Person',
        plan: 'free',
      }),
      { email: 'person@example.com', name: 'A Person' },
    );
    assert.deepEqual(parseProfile({ email: 7, name: '' }), {
      email: null,
      name: null,
    });
  });
});

describe('this Mac’s device entry', () => {
  test('a new id is 22 characters the service accepts, and differs each time', () => {
    const id = newDeviceId();
    assert.match(id, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(isDeviceId(id), true);
    assert.notEqual(newDeviceId(), id);
  });

  test('an id of another shape is not one', () => {
    for (const id of ['', 'a/b', 'a b', '../x', 'x'.repeat(65), 7, null])
      assert.equal(isDeviceId(id), false, String(id));
    assert.equal(isDeviceId('x'.repeat(64)), true);
  });

  test('what is said of this Mac is checked, and extra parts are dropped', () => {
    assert.deepEqual(
      deviceInfo({ ...DEVICE, hostname: 'someones-mac' }),
      DEVICE,
    );
    assert.deepEqual(deviceInfo({ ...DEVICE, arch: 'x64' })?.arch, 'x64');
    assert.ok(deviceInfo({ ...DEVICE, os: 'x'.repeat(40) }));
    assert.ok(deviceInfo({ ...DEVICE, appVersion: '2.0.0-beta.1+build.5' }));
  });

  test('anything the service would refuse is not sent at all', () => {
    const bad: unknown[] = [
      null,
      'macOS',
      { ...DEVICE, os: '' },
      { ...DEVICE, os: 'x'.repeat(41) },
      { ...DEVICE, os: 15 },
      { ...DEVICE, arch: 'ia32' },
      { ...DEVICE, arch: 'arm64 ' },
      { ...DEVICE, appVersion: '1.2' },
      { ...DEVICE, appVersion: 'v1.2.3' },
      { ...DEVICE, appVersion: '01.2.3' },
      { ...DEVICE, coreVersion: '' },
      { ...DEVICE, coreVersion: `1.2.3-${'a'.repeat(64)}` },
      { os: DEVICE.os, arch: DEVICE.arch, appVersion: DEVICE.appVersion },
    ];
    for (const raw of bad)
      assert.equal(deviceInfo(raw), null, JSON.stringify(raw));
  });

  test('the fields sent are exactly the four, and the two times are the service’s', () => {
    assert.deepEqual(
      [...DEVICE_FIELDS],
      ['os', 'arch', 'appVersion', 'coreVersion'],
    );
    const info = deviceInfo(DEVICE);
    assert.ok(info);
    const [first, later] = deviceWrites(info, false);
    assert.deepEqual(first, {
      fields: DEVICE,
      updateMask: ['os', 'arch', 'appVersion', 'coreVersion'],
      serverTimestamps: ['firstSeen', 'lastSeen'],
      exists: false,
    });
    assert.deepEqual(later, {
      fields: DEVICE,
      updateMask: ['os', 'arch', 'appVersion', 'coreVersion'],
      serverTimestamps: ['lastSeen'],
      exists: true,
    });
    // An entry known to be there is changed first, and made only if not.
    assert.deepEqual(deviceWrites(info, true), [later, first]);
  });

  test('only an answer about the entry being there or not tries the other write', () => {
    for (const word of [
      'ALREADY_EXISTS',
      'NOT_FOUND',
      'FAILED_PRECONDITION',
      'PERMISSION_DENIED',
    ])
      assert.equal(
        tryOtherWrite(new AccountRestError('other', word, 400)),
        true,
      );
    for (const error of [
      new AccountRestError('offline'),
      new AccountRestError('throttled', 'RESOURCE_EXHAUSTED', 429),
      new AccountRestError('other', 'INTERNAL', 500),
      new AccountRestError('signInAgain', 'TOKEN_EXPIRED', 400),
      new Error('PERMISSION_DENIED'),
    ])
      assert.equal(tryOtherWrite(error), false);
  });
});

describe('looking as the Mac wakes', () => {
  const HOUR = 3_600_000;
  test('never looked, or the last look failed: due', () => {
    assert.equal(dueOnWake({ now: START, lastTry: null, lastOk: null }), true);
    assert.equal(
      dueOnWake({
        now: START,
        lastTry: START - HOUR,
        lastOk: START - 2 * HOUR,
      }),
      true,
    );
    assert.equal(
      dueOnWake({ now: START, lastTry: START - HOUR, lastOk: null }),
      true,
    );
  });

  test('a look that worked less than six hours ago: not due', () => {
    assert.equal(
      dueOnWake({
        now: START,
        lastTry: START - HOUR,
        lastOk: START - HOUR + 5,
      }),
      false,
    );
    assert.equal(
      dueOnWake({
        now: START,
        lastTry: START - SYNC_EVERY_MS + 1,
        lastOk: START - SYNC_EVERY_MS + 1,
      }),
      false,
    );
  });

  test('six hours on: due, but never within a minute of the last', () => {
    assert.equal(
      dueOnWake({
        now: START,
        lastTry: START - SYNC_EVERY_MS,
        lastOk: START - SYNC_EVERY_MS,
      }),
      true,
    );
    assert.equal(
      dueOnWake({
        now: START,
        lastTry: START - WAKE_GAP_MS + 1,
        lastOk: START - SYNC_EVERY_MS,
      }),
      false,
    );
  });
});

describe('the kept file', () => {
  const good = {
    v: 1,
    uid: UID,
    deviceId: 'device-1',
    registered: true,
    entitlements: { plan: 'free', features: ['batch'], validUntil: null },
    profile: { email: null, name: 'A Person' },
    syncedAt: START,
  };

  test('a whole one is read, without anything else that was in it', () => {
    assert.deepEqual(parseKept(JSON.stringify({ ...good, extra: ID })), {
      uid: UID,
      deviceId: 'device-1',
      registered: true,
      entitlements: { plan: 'free', features: ['batch'], validUntil: null },
      profile: { email: null, name: 'A Person' },
      syncedAt: START,
    });
  });

  test('a broken one is not', () => {
    const bad = [
      '',
      'not json',
      '[]',
      JSON.stringify({ ...good, v: 2 }),
      JSON.stringify({ ...good, uid: 'a/b' }),
      JSON.stringify({ ...good, deviceId: '../other' }),
      JSON.stringify({ ...good, registered: 'yes' }),
      JSON.stringify({ ...good, syncedAt: -1 }),
      JSON.stringify({ ...good, syncedAt: 'now' }),
    ];
    for (const text of bad) assert.equal(parseKept(text), null, text);
  });
});

describe('a look at the person’s documents', () => {
  test('reads their two documents, each on its own, as them', async () => {
    const { sync, service } = setUp();
    await sync.run();
    assert.deepEqual(
      service
        .reads()
        .map((c) => c.url)
        .sort(),
      [`${DOCUMENTS}/entitlements/${UID}`, `${DOCUMENTS}/users/${UID}`],
    );
    for (const call of service.reads())
      assert.equal(call.headers.Authorization, `Bearer ${ID}`);
    // A read, a read and a write: nothing is listed or searched.
    assert.equal(service.calls.length, 3);
    assert.deepEqual(sync.profile(), {
      email: 'person@example.com',
      name: 'A Person',
    });
  });

  test('a first look makes the device entry: four fields, both times the service’s, only if not there', async () => {
    const { sync, service } = setUp();
    await sync.run();
    const id = (await kept())?.deviceId;
    assert.ok(isDeviceId(id));
    assert.deepEqual(service.writes(), [
      {
        update: {
          name: `${NAME}/users/${UID}/devices/${id}`,
          fields: DEVICE_TYPED,
        },
        updateMask: {
          fieldPaths: ['os', 'arch', 'appVersion', 'coreVersion'],
        },
        updateTransforms: [
          { fieldPath: 'firstSeen', setToServerValue: 'REQUEST_TIME' },
          { fieldPath: 'lastSeen', setToServerValue: 'REQUEST_TIME' },
        ],
        currentDocument: { exists: false },
      },
    ]);
    const commit = service.calls.at(-1);
    assert.equal(commit?.url, `${DOCUMENTS}:commit`);
    assert.equal(commit?.method, 'POST');
    assert.equal(commit?.headers.Authorization, `Bearer ${ID}`);
  });

  test('a later look changes the four fields and the time last seen, and leaves the time first seen', async () => {
    const { sync, service, clock, world } = setUp();
    await sync.run();
    const id = (await kept())?.deviceId;
    world.device = { ...DEVICE, appVersion: '1.3.0' };
    clock.fire();
    await sync.settled();
    assert.deepEqual(service.writes()[1], {
      update: {
        name: `${NAME}/users/${UID}/devices/${id}`,
        fields: { ...DEVICE_TYPED, appVersion: { stringValue: '1.3.0' } },
      },
      updateMask: { fieldPaths: ['os', 'arch', 'appVersion', 'coreVersion'] },
      updateTransforms: [
        { fieldPath: 'lastSeen', setToServerValue: 'REQUEST_TIME' },
      ],
      currentDocument: { exists: true },
    });
    assert.equal(service.writes().length, 2);
  });

  test('the same id is used after a restart, and the entry is changed, not made again', async () => {
    const { sync, service, make } = setUp();
    await sync.run();
    const id = (await kept())?.deviceId;
    sync.stop();
    const again = make();
    await again.run();
    const [, second] = service.writes();
    assert.equal(second.update.name, `${NAME}/users/${UID}/devices/${id}`);
    assert.deepEqual(second.currentDocument, { exists: true });
  });

  for (const [status, word] of [
    [409, 'ALREADY_EXISTS'],
    [403, 'PERMISSION_DENIED'],
  ] as const) {
    test(`an entry that was there after all (${word}) is changed instead, once`, async () => {
      const { sync, service, clock } = setUp();
      service.commits = [refused(status, word)];
      await sync.run();
      assert.deepEqual(
        service.writes().map((w) => w.currentDocument.exists),
        [false, true],
      );
      assert.deepEqual(
        service.writes()[1].updateTransforms.map((t) => t.fieldPath),
        ['lastSeen'],
      );
      assert.equal((await kept())?.registered, true);
      assert.equal(clock.due(), SYNC_EVERY_MS);
    });
  }

  test('an entry that is gone is made again', async () => {
    const { sync, service, clock } = setUp();
    await sync.run();
    service.commits = [missing];
    clock.fire();
    await sync.settled();
    assert.deepEqual(
      service.writes().map((w) => w.currentDocument.exists),
      [false, true, false],
    );
  });

  test('both ways refused: two tries, no more, and it is tried again later', async () => {
    const { sync, service, clock } = setUp();
    service.commits = [
      refused(403, 'PERMISSION_DENIED'),
      refused(403, 'PERMISSION_DENIED'),
    ];
    await sync.run();
    assert.equal(service.writes().length, 2);
    assert.equal((await kept())?.registered, false);
    assert.equal((await kept())?.syncedAt, null);
    assert.equal(clock.due(), SYNC_RETRY_MS);
  });

  test('a Mac that can’t be said as the service wants is not sent, and the rest is still read', async () => {
    const { sync, service, world } = setUp();
    world.device = { ...DEVICE, arch: 'ia32' };
    service.entitlements = found({
      features: { arrayValue: { values: [{ stringValue: 'batch' }] } },
    });
    await sync.run();
    assert.equal(service.writes().length, 0);
    assert.deepEqual(sync.entitlements().features, ['batch']);
  });

  test('missing entitlements are the free plan, and found ones are kept', async () => {
    const { sync, service, clock } = setUp();
    await sync.run();
    assert.deepEqual(sync.entitlements(), FREE);
    service.entitlements = found({
      plan: { stringValue: 'free' },
      features: { arrayValue: { values: [{ stringValue: 'batch' }] } },
      validUntil: { timestampValue: new Date(START).toISOString() },
    });
    clock.fire();
    await sync.settled();
    const read = { plan: 'free', features: ['batch'], validUntil: START };
    assert.deepEqual(sync.entitlements(), read);
    assert.deepEqual((await kept())?.entitlements, read);
    // Taken away on the service, they are gone here at the next look.
    service.entitlements = missing;
    clock.fire();
    await sync.settled();
    assert.deepEqual(sync.entitlements(), FREE);
  });

  test('offline keeps what was last read, writes nothing new, and tries again sooner', async () => {
    const { sync, service, clock } = setUp();
    service.entitlements = found({
      features: { arrayValue: { values: [{ stringValue: 'batch' }] } },
    });
    await sync.run();
    const before = await readFile(file(), 'utf8');
    service.entitlements = 'down';
    service.profile = 'down';
    clock.fire();
    await sync.settled();
    assert.deepEqual(sync.entitlements().features, ['batch']);
    assert.deepEqual(sync.profile()?.name, 'A Person');
    assert.equal(await readFile(file(), 'utf8'), before);
    assert.equal(service.writes().length, 1);
    assert.equal(clock.count(), 1);
    assert.equal(clock.due(), SYNC_RETRY_MS);
    // Back online, it is read again and the six hours begin anew.
    service.entitlements = missing;
    service.profile = found({ name: { stringValue: 'A Person' } });
    clock.fire();
    await sync.settled();
    assert.deepEqual(sync.entitlements(), FREE);
    assert.equal(clock.due(), SYNC_EVERY_MS);
  });

  test('offline at a start still knows what an earlier run read', async () => {
    const { sync, service, make } = setUp();
    service.entitlements = found({
      features: { arrayValue: { values: [{ stringValue: 'batch' }] } },
    });
    await sync.run();
    sync.stop();
    service.entitlements = 'down';
    service.profile = 'down';
    const again = make();
    await again.run();
    assert.deepEqual(again.entitlements().features, ['batch']);
  });

  test('a refusal to read is not an empty account', async () => {
    const { sync, service, clock } = setUp();
    service.entitlements = found({
      features: { arrayValue: { values: [{ stringValue: 'batch' }] } },
    });
    await sync.run();
    service.entitlements = refused(403, 'PERMISSION_DENIED');
    clock.fire();
    await sync.settled();
    assert.deepEqual(sync.entitlements().features, ['batch']);
    assert.equal(clock.due(), SYNC_RETRY_MS);
  });

  test('it looks again every six hours', async () => {
    const { sync, service, clock } = setUp();
    await sync.run();
    assert.equal(clock.count(), 1);
    assert.equal(clock.due(), SYNC_EVERY_MS);
    clock.fire();
    await sync.settled();
    assert.equal(service.reads().length, 4);
    assert.equal(clock.count(), 1);
    assert.equal(clock.due(), SYNC_EVERY_MS);
  });

  test('two askers at once share one look', async () => {
    const { sync, service } = setUp();
    await Promise.all([sync.run(), sync.run(), sync.run()]);
    assert.equal(service.calls.length, 3);
  });

  test('waking looks only when a look is due', async () => {
    const { sync, service, clock } = setUp();
    await sync.run();
    clock.jump(SYNC_EVERY_MS - 1);
    await sync.wake();
    assert.equal(service.calls.length, 3);
    // Asleep past the six hours, which the timer didn't count.
    clock.jump(1);
    await sync.wake();
    assert.equal(service.calls.length, 6);
    // And not again a moment later.
    clock.jump(1000);
    await sync.wake();
    assert.equal(service.calls.length, 6);
  });

  test('waking after a failed look tries again, a minute on at the soonest', async () => {
    const { sync, service, clock } = setUp();
    service.profile = 'down';
    await sync.run();
    const asked = service.calls.length;
    clock.jump(WAKE_GAP_MS - 1);
    await sync.wake();
    assert.equal(service.calls.length, asked);
    clock.jump(1);
    service.profile = found({});
    await sync.wake();
    assert.equal(service.writes().length, 1);
  });

  test('a session that is over is not asked again until the next sign-in', async () => {
    const { sync, service, clock, world } = setUp();
    world.token = async () => {
      throw new AccountRestError('signInAgain', 'TOKEN_EXPIRED', 400);
    };
    await sync.run();
    assert.equal(service.calls.length, 0);
    assert.equal(clock.count(), 0);
  });

  test('nobody signed in: no request, no file, no timer', async () => {
    const { sync, service, clock, world } = setUp();
    world.who = null;
    await sync.run();
    await sync.wake();
    assert.equal(service.calls.length, 0);
    assert.equal(clock.count(), 0);
    assert.deepEqual(await readdir(dir), []);
    assert.deepEqual(sync.entitlements(), FREE);
    assert.equal(sync.profile(), null);
  });

  test('an id that could step out of a document’s name is never asked for', async () => {
    const { sync, service, world } = setUp();
    for (const who of ['a/b', '../entitlements/x', 'a b', '']) {
      world.who = who;
      await sync.run();
    }
    assert.equal(service.calls.length, 0);
    assert.deepEqual(await readdir(dir), []);
  });

  test('the file holds no token, and only the person can read it', async () => {
    const { sync } = setUp();
    await sync.run();
    assert.equal((await readFile(file(), 'utf8')).includes(ID), false);
    assert.deepEqual(await readdir(dir), [SYNC_FILE]);
    assert.equal((await stat(file())).mode & 0o777, 0o600);
  });
});

describe('signing out, and someone else signing in', () => {
  test('forgetting leaves no file, no timer and nothing read', async () => {
    const { sync, service, clock, world } = setUp();
    service.entitlements = found({
      features: { arrayValue: { values: [{ stringValue: 'batch' }] } },
    });
    await sync.run();
    world.who = null;
    await sync.forget();
    assert.deepEqual(await readdir(dir), []);
    assert.equal(clock.count(), 0);
    assert.deepEqual(sync.entitlements(), FREE);
    assert.equal(sync.profile(), null);
  });

  test('a look under way when the person signs out writes nothing after', async () => {
    const { sync, service, clock, world } = setUp();
    let open = () => {};
    service.gate = new Promise((resolve) => (open = resolve));
    const look = sync.run();
    while (service.calls.length === 0)
      await new Promise((resolve) => setImmediate(resolve));
    world.who = null;
    const forgotten = sync.forget();
    open();
    await Promise.all([look, forgotten]);
    await sync.settled();
    assert.deepEqual(await readdir(dir), []);
    assert.equal(clock.count(), 0);
    assert.equal(service.writes().length, 0);
    assert.deepEqual(sync.entitlements(), FREE);
  });

  test('the next sign-in after signing out is a new device', async () => {
    const { sync, service, world } = setUp();
    await sync.run();
    world.who = null;
    await sync.forget();
    world.who = UID;
    await sync.run();
    const [first, second] = service.writes();
    assert.notEqual(first.update.name, second.update.name);
    assert.deepEqual(second.currentDocument, { exists: false });
  });

  test('someone else signing in gets their own id and none of what was read', async () => {
    const { sync, service, world } = setUp();
    service.entitlements = found({
      features: { arrayValue: { values: [{ stringValue: 'batch' }] } },
    });
    await sync.run();
    const first = (await kept())?.deviceId;
    world.who = OTHER;
    assert.deepEqual(sync.entitlements(), FREE);
    assert.equal(sync.profile(), null);
    service.entitlements = missing;
    await sync.run();
    const now = await kept();
    assert.equal(now?.uid, OTHER);
    assert.notEqual(now?.deviceId, first);
    assert.equal(
      service.writes()[1].update.name,
      `${NAME}/users/${OTHER}/devices/${now?.deviceId}`,
    );
    assert.deepEqual(service.writes()[1].currentDocument, { exists: false });
    assert.deepEqual(sync.entitlements(), FREE);
  });

  test('a look for one person never lands on the next', async () => {
    const { sync, service, world } = setUp();
    service.entitlements = found({
      features: { arrayValue: { values: [{ stringValue: 'batch' }] } },
    });
    let open = () => {};
    service.gate = new Promise((resolve) => (open = resolve));
    const look = sync.run();
    while (service.calls.length === 0)
      await new Promise((resolve) => setImmediate(resolve));
    world.who = OTHER;
    service.entitlements = missing;
    const next = sync.run();
    open();
    service.gate = null;
    await Promise.all([look, next]);
    await sync.settled();
    assert.deepEqual(sync.entitlements(), FREE);
    assert.equal((await kept())?.uid, OTHER);
    // The first person's device was never written once they were gone.
    for (const write of service.writes())
      assert.ok(write.update.name.includes(`/users/${OTHER}/`));
  });

  test('a file about someone else, or a broken one, is not used', async () => {
    for (const text of [
      JSON.stringify({
        v: 1,
        uid: OTHER,
        deviceId: 'their-device',
        registered: true,
        entitlements: { plan: 'free', features: ['batch'], validUntil: null },
        profile: null,
        syncedAt: START,
      }),
      'not json',
    ]) {
      const { sync, service } = setUp();
      await writeFile(file(), text);
      await sync.run();
      const now = await kept();
      assert.equal(now?.uid, UID);
      assert.notEqual(now?.deviceId, 'their-device');
      assert.deepEqual(service.writes()[0].currentDocument, { exists: false });
      assert.deepEqual(sync.entitlements(), FREE);
    }
  });

  test('stopping ends the timer and keeps the file', async () => {
    const { sync, clock } = setUp();
    await sync.run();
    sync.stop();
    assert.equal(clock.count(), 0);
    assert.equal(existsSync(file()), true);
  });
});

describe('the look as part of the account service', () => {
  const CODE = 'handback-code-Jq4_made-up';
  const HOSTING = CLOUD_PROJECTS.staging.hostingBase;
  const PROJECT = CLOUD_PROJECTS.staging.projectId;
  const sealer: SessionSealer = {
    available: async () => true,
    encrypt: async (text) => Buffer.from(Buffer.from(text).toString('hex')),
    decrypt: async (data) => Buffer.from(data.toString(), 'hex').toString(),
  };

  function rig(accounts: 'on' | 'off' = 'on') {
    const account = path.join(dir, 'account');
    const requests: { url: string; body: string }[] = [];
    const answer = (body: unknown, status = 200) => ({
      ok: status < 300,
      status,
      text: async () => JSON.stringify(body),
    });
    const world = { lookup: true, gate: null as Promise<void> | null };
    const fetch: RestFetch = async (url, init) => {
      requests.push({ url, body: init.body ?? '' });
      if (url.includes('accounts:lookup') && world.gate) await world.gate;
      if (url === `${HOSTING}/api/exchangeDesktopCode`)
        return answer({ customToken: 'custom-token-Zr8.made-up' });
      if (url.includes('accounts:signInWithCustomToken'))
        return answer({
          idToken: ID,
          refreshToken: 'refresh-Vw5',
          expiresIn: '3600',
        });
      if (url.includes('accounts:lookup'))
        return world.lookup
          ? answer({ users: [{ localId: UID, emailVerified: true }] })
          : answer({ error: { message: 'INTERNAL' } }, 500);
      if (url.includes('/token'))
        return answer({
          id_token: ID,
          refresh_token: 'refresh-Vw5',
          expires_in: '3600',
          user_id: UID,
        });
      if (url.endsWith(':commit')) return answer({ writeResults: [{}] });
      if (url.includes('/documents/'))
        return answer({ error: { status: 'NOT_FOUND' } }, 404);
      throw new Error('Not part of this test.');
    };
    const told: AccountState[] = [];
    const service = createAccountService({
      config: { ...CLOUD_PROJECTS.staging, accounts },
      dir: account,
      sealer,
      fetch,
      device: () => DEVICE,
      onState: (state) => told.push(state),
      now: () => START,
      timers: { set: () => 0, clear: () => {} },
    });
    const signIn = async () => {
      const { url } = service.signIn();
      const state = new URL(url).searchParams.get('state');
      await service.finishSignIn({ code: CODE, state });
      await service.settled();
    };
    const documents = () =>
      requests.filter((r) => r.url.startsWith(FIRESTORE_BASE));
    return { account, service, signIn, requests, documents, told, world };
  }

  test('a sign-in is followed by a look, on the signed-in person’s documents only', async () => {
    const { service, signIn, documents, account, told } = rig();
    await service.start();
    await service.settled();
    assert.equal(documents().length, 0);
    await signIn();
    const base = `${FIRESTORE_BASE}/projects/${PROJECT}/databases/(default)/documents`;
    assert.deepEqual(
      documents()
        .map((r) => r.url)
        .sort(),
      [`${base}/entitlements/${UID}`, `${base}/users/${UID}`, `${base}:commit`],
    );
    assert.deepEqual(await readdir(account).then((names) => names.sort()), [
      'session.bin',
      'state.json',
      SYNC_FILE,
    ]);
    // The state a face is told is as it was: the look adds nothing to it.
    assert.deepEqual(Object.keys(told.at(-1) ?? {}).sort(), [
      'checkedAt',
      'kind',
      'plan',
      'problem',
      'user',
    ]);
    assert.equal(service.allows('anything'), true);
  });

  test('a newer Offlane’s sign-in keeps its record until the person signs out', async () => {
    const { service, signIn } = rig();
    await signIn();
    service.stop();
    const account = path.join(dir, 'account');
    const state = path.join(account, 'state.json');
    const sync = path.join(account, SYNC_FILE);
    const newer = JSON.stringify({ v: 2, state: { kind: 'somethingNew' } });
    await writeFile(state, newer);
    // A copy of the record set aside by an earlier start.
    const aside = `${sync}.unreadable-1`;
    await writeFile(aside, '{"v":1,');
    // And of the sign-in's own files, which signing out removes too.
    await writeFile(`${state}.unreadable-1`, '{"v":1,');
    await writeFile(path.join(account, 'session.bin.unreadable-1'), 'x');
    const record = await readFile(sync);

    const again = rig();
    await again.service.start();
    await again.service.settled();
    assert.equal(again.service.state().kind, 'signedOut');
    assert.equal(again.documents().length, 0);
    // Neither the sign-in nor its record is touched while it is held.
    assert.equal(await readFile(state, 'utf8'), newer);
    assert.deepEqual(await readFile(sync), record);
    assert.equal(existsSync(aside), true);

    // Signing out is the person's to ask: nothing of the account is left.
    await again.service.signOut();
    assert.equal(existsSync(account), false);
  });

  test('signing in again while a newer Offlane’s sign-in is held writes over neither', async () => {
    const { service, signIn } = rig();
    await signIn();
    service.stop();
    const account = path.join(dir, 'account');
    const state = path.join(account, 'state.json');
    const sync = path.join(account, SYNC_FILE);
    const newer = JSON.stringify({ v: 2, state: { kind: 'somethingNew' } });
    await writeFile(state, newer);
    // The record is that newer Offlane's, for whoever is signed in there.
    const kept = JSON.parse(await readFile(sync, 'utf8')) as { uid: string };
    await writeFile(sync, JSON.stringify({ ...kept, uid: OTHER }));
    const record = await readFile(sync);
    const session = await readFile(path.join(account, 'session.bin'));

    const again = rig();
    await again.service.start();
    await again.signIn();
    again.service.stop();
    assert.equal(await readFile(state, 'utf8'), newer);
    assert.deepEqual(
      await readFile(path.join(account, 'session.bin')),
      session,
    );
    assert.deepEqual(await readFile(sync), record);
  });

  test('a sign-in cancelled while a newer Offlane’s is held leaves that one', async () => {
    const { service, signIn } = rig();
    await signIn();
    service.stop();
    const account = path.join(dir, 'account');
    const state = path.join(account, 'state.json');
    const sync = path.join(account, SYNC_FILE);
    const newer = JSON.stringify({ v: 2, state: { kind: 'somethingNew' } });
    await writeFile(state, newer);
    const record = await readFile(sync);

    const again = rig();
    await again.service.start();
    let open = () => {};
    again.world.gate = new Promise((resolve) => (open = resolve));
    const { url } = again.service.signIn();
    const finishing = again.service
      .finishSignIn({
        code: CODE,
        state: new URL(url).searchParams.get('state'),
      })
      .catch(() => {});
    while (!again.requests.some((r) => r.url.includes('accounts:lookup'))) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const cancelled = again.service.cancelSignIn();
    open();
    await cancelled;
    await finishing;
    await again.service.settled();
    again.service.stop();
    assert.equal(await readFile(state, 'utf8'), newer);
    assert.deepEqual(await readFile(sync), record);
  });

  test('asking the service again looks again, and so does a start with someone kept', async () => {
    const { service, signIn, documents } = rig();
    await signIn();
    await service.refresh();
    await service.settled();
    assert.equal(documents().length, 6);
    service.stop();
    const again = rig();
    await again.service.start();
    await again.service.settled();
    assert.equal(again.documents().length, 3);
    // The entry is this Mac's own from before: changed, not made anew.
    const { writes } = JSON.parse(again.documents().at(-1)?.body ?? '') as {
      writes: Write[];
    };
    assert.deepEqual(writes[0].currentDocument, { exists: true });
  });

  test('signing out leaves nothing, and nothing more is asked', async () => {
    const { service, signIn, account, requests } = rig();
    await signIn();
    await service.signOut();
    await service.settled();
    assert.equal(existsSync(account), false);
    const asked = requests.length;
    service.wake();
    await service.settled();
    assert.equal(requests.length, asked);
  });

  test('Erase All leaves nothing, with sign-in on or turned off since', async () => {
    const on = rig();
    await on.signIn();
    await on.service.erase();
    assert.equal(existsSync(on.account), false);

    const kept = rig();
    await kept.signIn();
    kept.service.stop();
    const off = rig('off');
    await off.service.erase();
    assert.equal(existsSync(off.account), false);
    assert.equal(off.requests.length, 0);
    assert.equal(off.service.allows('anything'), true);
  });

  test('a sign-in that ends with nobody signed in leaves nothing read for the one before', async () => {
    const { service, signIn, account, world } = rig();
    await signIn();
    assert.equal(existsSync(path.join(account, SYNC_FILE)), true);
    // The link comes back, but the new person can't be looked up.
    world.lookup = false;
    const { url } = service.signIn();
    await assert.rejects(
      service.finishSignIn({
        code: CODE,
        state: new URL(url).searchParams.get('state'),
      }),
    );
    await service.settled();
    assert.deepEqual(service.state(), { kind: 'signedOut' });
    assert.equal(existsSync(path.join(account, SYNC_FILE)), false);
    assert.equal(existsSync(path.join(account, 'session.bin')), false);
  });

  test('with sign-in off, a start makes no file and asks nothing', async () => {
    const { service, account, requests } = rig('off');
    await service.start();
    service.wake();
    await service.settled();
    assert.equal(existsSync(account), false);
    assert.equal(requests.length, 0);
  });
});
