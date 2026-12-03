// SPDX-License-Identifier: GPL-3.0-or-later
// The limits that span connections, each decided on its own with a clock the
// test moves: a grant's calls and connections, a process's failed hellos, a
// grant's jobs, and how much text a grant is given back.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Principal } from '../shared/core/principal';
import {
  capText,
  FAILED_HELLO_WINDOW_MS,
  GRANT_CALL_BURST,
  GRANT_CALLS_PER_SECOND,
  grantJobsUnderWay,
  HELLO_REFUSED_MS,
  Limits,
  MAX_FAILED_HELLOS,
  MAX_GRANT_CONNECTIONS,
  MAX_GRANT_JOBS,
  MAX_GRANT_TEXT_BYTES,
  mayAddGrantJobs,
  type RunForLimit,
  TokenBucket,
} from '../src/transport/limits';

/** A clock the test moves by hand. */
const clock = (start = 1_000) => {
  let now = start;
  return {
    now: () => now,
    move: (ms: number) => {
      now += ms;
    },
  };
};

/** How many takes succeed in a row before the first refusal. */
const takeAll = (take: () => boolean, most = 10_000) => {
  let taken = 0;
  while (taken < most && take()) taken += 1;
  return taken;
};

test('the limits are the ones the person was promised', () => {
  assert.equal(MAX_GRANT_CONNECTIONS, 8);
  assert.equal(MAX_FAILED_HELLOS, 3);
  assert.equal(FAILED_HELLO_WINDOW_MS, 60_000);
  assert.equal(HELLO_REFUSED_MS, 60_000);
  assert.equal(GRANT_CALLS_PER_SECOND, 30);
  assert.equal(GRANT_CALL_BURST, 60);
  assert.equal(MAX_GRANT_JOBS, 8);
  assert.equal(MAX_GRANT_TEXT_BYTES, 200 * 1024);
});

test('a bucket gives its burst, then only its rate', () => {
  const time = clock();
  const bucket = new TokenBucket(30, 60, time.now);
  assert.equal(
    takeAll(() => bucket.take()),
    60,
  );
  assert.equal(bucket.take(), false, 'empty, and nothing taken');
  time.move(100);
  assert.equal(
    takeAll(() => bucket.take()),
    3,
    '30 a second is 3 in 100 ms',
  );
  time.move(1_000);
  assert.equal(
    takeAll(() => bucket.take()),
    30,
  );
});

test('a bucket never holds more than its burst, however long it waits', () => {
  const time = clock();
  const bucket = new TokenBucket(30, 60, time.now);
  time.move(24 * 60 * 60 * 1_000);
  assert.equal(bucket.full, true);
  assert.equal(
    takeAll(() => bucket.take()),
    60,
  );
});

test('a clock that goes back takes nothing away and gives nothing', () => {
  const time = clock(50_000);
  const bucket = new TokenBucket(30, 60, time.now);
  assert.equal(
    takeAll(() => bucket.take()),
    60,
  );
  time.move(-10_000);
  assert.equal(bucket.take(), false);
  time.move(1_000);
  assert.equal(
    takeAll(() => bucket.take()),
    30,
    'counted from where it was',
  );
});

test('a grant may call 30 a second, with a burst of 60, and no more', () => {
  const time = clock();
  const limits = new Limits({ now: time.now });
  assert.equal(
    takeAll(() => limits.takeCall('g1')),
    60,
  );
  assert.equal(limits.takeCall('g1'), false);
  time.move(1_000);
  assert.equal(
    takeAll(() => limits.takeCall('g1')),
    30,
  );
  assert.equal(
    takeAll(() => limits.takeCall('g2')),
    60,
    'another grant has its own allowance',
  );
});

test('closing every connection doesn’t refill a grant’s allowance', () => {
  const time = clock();
  const limits = new Limits({ now: time.now });
  assert.ok(limits.joinGrant('g1', 'a'));
  takeAll(() => limits.takeCall('g1'));
  limits.leaveGrant('g1', 'a');
  assert.ok(limits.joinGrant('g1', 'b'));
  assert.equal(limits.takeCall('g1'), false);
});

test('allowances that have filled again are let go once there are many', () => {
  const time = clock();
  const limits = new Limits({ now: time.now });
  for (let i = 0; i < 400; i += 1) {
    limits.joinGrant(`g${i}`, 'c');
    limits.takeCall(`g${i}`);
    limits.leaveGrant(`g${i}`, 'c');
  }
  assert.ok(limits.trackedGrants > 256, 'not yet full again');
  time.move(10_000);
  limits.joinGrant('last', 'c');
  limits.leaveGrant('last', 'c');
  assert.equal(limits.trackedGrants, 0);
});

test('an allowance still in use is kept, however many there are', () => {
  const time = clock();
  const limits = new Limits({ now: time.now });
  limits.joinGrant('busy', 'c');
  takeAll(() => limits.takeCall('busy'));
  for (let i = 0; i < 400; i += 1) {
    limits.takeCall(`g${i}`);
    limits.joinGrant(`g${i}`, 'c');
    limits.leaveGrant(`g${i}`, 'c');
  }
  time.move(10_000);
  limits.joinGrant('last', 'c');
  limits.leaveGrant('last', 'c');
  // Ten seconds is 300 calls' worth, so an empty bucket would be full by now
  // anyway; one with a connection open is kept either way.
  assert.equal(limits.trackedGrants, 1);
});

test('a grant may have 8 connections at once, and a ninth is refused', () => {
  const limits = new Limits();
  for (let i = 0; i < 8; i += 1) assert.ok(limits.joinGrant('g1', `c${i}`));
  assert.equal(limits.joinGrant('g1', 'c8'), false);
  assert.equal(limits.grantConnections('g1'), 8);
  assert.ok(limits.joinGrant('g2', 'c8'), 'another grant has its own');
  limits.leaveGrant('g1', 'c3');
  assert.ok(limits.joinGrant('g1', 'c8'), 'a place given back is taken');
  assert.equal(limits.joinGrant('g1', 'c9'), false);
});

test('one connection holds one place, however often it is counted', () => {
  const limits = new Limits();
  assert.ok(limits.joinGrant('g1', 'c'));
  assert.ok(limits.joinGrant('g1', 'c'));
  assert.equal(limits.grantConnections('g1'), 1);
  limits.leaveGrant('g1', 'c');
  limits.leaveGrant('g1', 'c');
  limits.leaveGrant('nobody', 'c');
  assert.equal(limits.grantConnections('g1'), 0);
});

test('three failed hellos in a minute turn a process away for a minute', () => {
  const time = clock();
  const limits = new Limits({ now: time.now });
  limits.helloFailed(500);
  limits.helloFailed(500);
  assert.equal(limits.helloRefused(500), false);
  limits.helloFailed(500);
  assert.equal(limits.helloRefused(500), true);
  assert.equal(limits.helloRefused(501), false, 'only that process');
  time.move(59_999);
  assert.equal(limits.helloRefused(500), true);
  time.move(1);
  assert.equal(limits.helloRefused(500), false);
  limits.helloFailed(500);
  assert.equal(
    limits.helloRefused(500),
    false,
    'it starts again with a clean slate',
  );
});

test('failures more than a minute apart don’t add up', () => {
  const time = clock();
  const limits = new Limits({ now: time.now });
  for (let i = 0; i < 10; i += 1) {
    limits.helloFailed(500);
    time.move(30_001);
  }
  assert.equal(limits.helloRefused(500), false);
});

test('failing while turned away doesn’t make the wait longer', () => {
  const time = clock();
  const limits = new Limits({ now: time.now });
  for (let i = 0; i < 3; i += 1) limits.helloFailed(500);
  time.move(30_000);
  for (let i = 0; i < 10; i += 1) limits.helloFailed(500);
  time.move(30_000);
  assert.equal(limits.helloRefused(500), false);
});

test('many processes failing can’t grow the table without end, or lift a refusal', () => {
  const time = clock();
  const limits = new Limits({ now: time.now });
  for (let i = 0; i < 3; i += 1) limits.helloFailed(1);
  for (let pid = 2; pid < 5_000; pid += 1) limits.helloFailed(pid);
  assert.ok(limits.trackedPeers <= 1_024);
  assert.equal(limits.helloRefused(1), true);
});

const grant = (id: string): Principal => ({
  kind: 'grant',
  grant: id,
  name: id,
});

test('a grant’s jobs under way are its queued and running ones only', () => {
  const runs: RunForLimit[] = [
    { status: 'queued', by: grant('g1') },
    { status: 'running', by: grant('g1') },
    { status: 'done', by: grant('g1') },
    { status: 'failed', by: grant('g1') },
    { status: 'cancelled', by: grant('g1') },
    { status: 'running', by: grant('g2') },
    { status: 'running', by: { kind: 'app' } },
    { status: 'running' },
  ];
  assert.equal(grantJobsUnderWay(runs, 'g1'), 2);
  assert.equal(grantJobsUnderWay(runs, 'g2'), 1);
  assert.equal(grantJobsUnderWay(runs, 'nobody'), 0);
});

test('a grant may have 8 jobs under way, and a request that would pass that is refused whole', () => {
  const runs = (count: number): RunForLimit[] =>
    Array.from({ length: count }, () => ({
      status: 'queued' as const,
      by: grant('g1'),
    }));
  assert.ok(mayAddGrantJobs(runs(7), 'g1', 1));
  assert.equal(mayAddGrantJobs(runs(8), 'g1', 1), false);
  assert.ok(mayAddGrantJobs(runs(5), 'g1', 3));
  assert.equal(mayAddGrantJobs(runs(6), 'g1', 3), false, 'all or none');
  assert.equal(mayAddGrantJobs([], 'g1', 9), false);
  assert.ok(
    mayAddGrantJobs(runs(8), 'g2', 8),
    'another grant’s jobs are not counted',
  );
  for (const adding of [-1, 0.5, Number.NaN, Infinity]) {
    assert.equal(mayAddGrantJobs([], 'g1', adding), false);
  }
});

test('text within the limit is given back as it is', () => {
  assert.deepEqual(capText('hello'), { text: 'hello', cut: false });
  const exact = 'a'.repeat(MAX_GRANT_TEXT_BYTES);
  assert.deepEqual(capText(exact), { text: exact, cut: false });
});

test('longer text is cut to the limit, never through a character', () => {
  assert.deepEqual(capText('a'.repeat(MAX_GRANT_TEXT_BYTES + 1)), {
    text: 'a'.repeat(MAX_GRANT_TEXT_BYTES),
    cut: true,
  });
  // "é" is two bytes and "😀" four: a cut inside either goes back before it.
  assert.deepEqual(capText('abé', 3), { text: 'ab', cut: true });
  assert.deepEqual(capText('abé', 4), { text: 'abé', cut: false });
  for (let max = 0; max < 8; max += 1) {
    const { text } = capText('a😀b😀', max);
    assert.ok(Buffer.byteLength(text) <= max);
    assert.ok(!text.includes('�'), 'no broken character');
    assert.ok('a😀b😀'.startsWith(text));
  }
  const many = '😀'.repeat(MAX_GRANT_TEXT_BYTES);
  const capped = capText(many);
  assert.ok(capped.cut);
  assert.equal(Buffer.byteLength(capped.text), MAX_GRANT_TEXT_BYTES);
});
