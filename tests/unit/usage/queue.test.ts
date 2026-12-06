// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  asQueued,
  asSent,
  createUsageQueue,
  MAX_AGE_MS,
  MAX_QUEUED,
  MAX_RECENT,
  parseLines,
  QUEUE_FILE,
  RECENT_FILE,
  type QueuedEvent,
} from '../../../src/usage/queue';
import { MAX_ENGAGEMENT_MS } from '../../../src/usage/session';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'usage-queue-')));
after(() => rmSync(root, { recursive: true, force: true }));

const START = 1_800_000_000_000;

let made = 0;
/** A usage folder of its own, as turning sharing on leaves it. */
function fresh() {
  const dir = path.join(root, String((made += 1)), 'usage');
  mkdirSync(dir, { recursive: true });
  return dir;
}

const event = (at = START, via = 'hotkey'): QueuedEvent => ({
  name: 'launcher_shown',
  params: { via },
  face: 'classic',
  session_id: Math.floor(at / 1000),
  engagement_time_msec: 1,
  at,
});

const lines = (dir: string, file: string) =>
  readFileSync(path.join(dir, file), 'utf8')
    .split('\n')
    .filter((line) => line !== '');

/** Values that must never get into an event, whatever carries them. */
const HOSTILE = [
  '/Users/someone/Documents/tax-2026.pdf',
  '~/Desktop/notes.txt',
  'https://example.com/private?token=abc',
  'someone@example.com',
  'x'.repeat(500),
];

describe('what may wait to be sent', () => {
  test('a checked event with its numbers is taken as it is', () => {
    assert.deepEqual(asQueued(event()), event());
    assert.deepEqual(asQueued({ ...event(), name: 'usage_on', params: {} }), {
      ...event(),
      name: 'usage_on',
      params: {},
    });
  });

  test('a value that is not on its list is refused, wherever it is put', () => {
    for (const text of HOSTILE) {
      assert.equal(asQueued({ ...event(), params: { via: text } }), null);
      assert.equal(asQueued({ ...event(), name: text }), null);
      assert.equal(asQueued({ ...event(), face: text }), null);
      assert.equal(asQueued({ ...event(), session_id: text }), null);
      assert.equal(asQueued({ ...event(), engagement_time_msec: text }), null);
      assert.equal(asQueued({ ...event(), at: text }), null);
      assert.equal(asQueued({ ...event(), note: text }), null);
      assert.equal(
        asQueued({ ...event(), params: { via: 'hotkey', path: text } }),
        null,
      );
      assert.equal(
        asSent({ ...event(), session_id: undefined, at: text }),
        null,
      );
    }
  });

  test('numbers out of range are refused', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2 ** 60]) {
      assert.equal(asQueued({ ...event(), session_id: bad }), null);
      assert.equal(asQueued({ ...event(), at: bad }), null);
      assert.equal(asQueued({ ...event(), engagement_time_msec: bad }), null);
    }
    assert.equal(
      asQueued({ ...event(), engagement_time_msec: MAX_ENGAGEMENT_MS + 1 }),
      null,
    );
    assert.notEqual(
      asQueued({ ...event(), engagement_time_msec: MAX_ENGAGEMENT_MS }),
      null,
    );
  });

  test('anything that is not a plain event is refused', () => {
    for (const bad of [null, undefined, 'tool_run', 3, [], [event()]]) {
      assert.equal(asQueued(bad), null);
      assert.equal(asSent(bad), null);
    }
  });

  test('lines that are not events are left out', () => {
    const text = [
      JSON.stringify(event()),
      'not json',
      '',
      JSON.stringify({ ...event(), params: { via: HOSTILE[0] } }),
      JSON.stringify(event(START + 1)),
    ].join('\n');
    assert.deepEqual(parseLines(text, asQueued), [event(), event(START + 1)]);
  });
});

describe('the queue on disk', () => {
  test('takes nothing and writes nothing until it is opened', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.add(event());
    assert.equal(queue.size(), 0);
    assert.deepEqual(readdirSync(dir), []);
  });

  test('an event added is on disk, and is there after a restart', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    await queue.add(event(START));
    await queue.add(event(START + 5));
    assert.equal(queue.size(), 2);
    assert.equal(queue.oldest(), START);
    assert.equal(lines(dir, QUEUE_FILE).length, 2);

    const again = createUsageQueue({ dir });
    await again.open(START + 10);
    assert.deepEqual(await again.next(25, START + 10), [
      event(START),
      event(START + 5),
    ]);
  });

  test('an event that does not pass the check is not kept', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    for (const text of HOSTILE) {
      await queue.add({ ...event(), params: { via: text } });
      await queue.add({ ...event(), face: text } as unknown as QueuedEvent);
    }
    assert.equal(queue.size(), 0);
    assert.equal(existsSync(path.join(dir, QUEUE_FILE)), false);
  });

  test('a file changed by hand cannot put anything into the queue', async () => {
    const dir = fresh();
    writeFileSync(
      path.join(dir, QUEUE_FILE),
      [
        JSON.stringify(event(START)),
        ...HOSTILE.map((text) =>
          JSON.stringify({ ...event(), params: { via: text } }),
        ),
        JSON.stringify({ ...event(), secret: 'x' }),
        '{"name":"tool_run"}',
        'garbage',
      ].join('\n'),
    );
    writeFileSync(
      path.join(dir, RECENT_FILE),
      `${JSON.stringify({ name: 'launcher_shown', params: { via: HOSTILE[0] }, face: 'classic', at: START })}\n`,
    );
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    assert.deepEqual(await queue.next(25, START), [event(START)]);
    assert.deepEqual(queue.recent(), []);
    // The lines that were dropped are gone from the disk as well.
    await queue.add(event(START + 1));
    assert.equal(lines(dir, QUEUE_FILE).length, 2);
    assert.equal(existsSync(path.join(dir, RECENT_FILE)), false);
    for (const text of HOSTILE) {
      assert.equal(
        readFileSync(path.join(dir, QUEUE_FILE), 'utf8').includes(text),
        false,
      );
    }
  });

  test('holds 1,000 at most: the oldest go first', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    const adds: Promise<void>[] = [];
    for (let i = 0; i < MAX_QUEUED + 5; i += 1) {
      adds.push(queue.add(event(START + i)));
    }
    await Promise.all(adds);
    assert.equal(queue.size(), MAX_QUEUED);
    assert.equal(queue.oldest(), START + 5);
    assert.equal(lines(dir, QUEUE_FILE).length, MAX_QUEUED);

    const again = createUsageQueue({ dir });
    await again.open(START + MAX_QUEUED);
    assert.equal(again.size(), MAX_QUEUED);
    assert.equal(again.oldest(), START + 5);
  });

  test('a longer file from elsewhere is cut to the newest 1,000', async () => {
    const dir = fresh();
    const many = Array.from({ length: MAX_QUEUED + 20 }, (_, i) =>
      JSON.stringify(event(START + i)),
    );
    writeFileSync(path.join(dir, QUEUE_FILE), many.join('\n'));
    const queue = createUsageQueue({ dir });
    await queue.open(START + MAX_QUEUED + 20);
    assert.equal(queue.size(), MAX_QUEUED);
    assert.equal(queue.oldest(), START + 20);
  });

  test('events 71 hours old are dropped, at start and before sending', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    await queue.add(event(START));
    await queue.add(event(START + 1000));

    // One millisecond short: both still go.
    assert.equal((await queue.next(25, START + MAX_AGE_MS - 1)).length, 2);
    assert.deepEqual(await queue.next(25, START + MAX_AGE_MS), [
      event(START + 1000),
    ]);
    assert.equal(lines(dir, QUEUE_FILE).length, 1);

    const again = createUsageQueue({ dir });
    await again.open(START + 1000 + MAX_AGE_MS);
    assert.equal(again.size(), 0);
    await again.add(event(START + 1000 + MAX_AGE_MS));
    assert.equal(lines(dir, QUEUE_FILE).length, 1);
  });

  test('`next` gives the oldest, as many as asked for at most', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    for (let i = 0; i < 30; i += 1) await queue.add(event(START + i));
    const batch = await queue.next(25, START + 30);
    assert.equal(batch.length, 25);
    assert.equal(batch[0].at, START);
    assert.equal(queue.size(), 30);
  });

  test('sent events leave the queue and go on the recent list', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    for (let i = 0; i < 3; i += 1) await queue.add(event(START + i));
    const batch = await queue.next(2, START + 3);
    await queue.done(batch, { sent: true });
    assert.equal(queue.size(), 1);
    assert.equal(lines(dir, QUEUE_FILE).length, 1);
    assert.deepEqual(queue.recent(), [
      {
        name: 'launcher_shown',
        params: { via: 'hotkey' },
        face: 'classic',
        at: START,
      },
      {
        name: 'launcher_shown',
        params: { via: 'hotkey' },
        face: 'classic',
        at: START + 1,
      },
    ]);

    await queue.done(await queue.next(2, START + 3), { sent: true });
    assert.equal(existsSync(path.join(dir, QUEUE_FILE)), false);

    const again = createUsageQueue({ dir });
    await again.open(START + 3);
    assert.equal(again.size(), 0);
    assert.equal(again.recent().length, 3);
  });

  test('events let go without being sent are not on the recent list', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    await queue.add(event());
    await queue.done(await queue.next(25, START), { sent: false });
    assert.equal(queue.size(), 0);
    assert.deepEqual(queue.recent(), []);
    assert.deepEqual(readdirSync(dir), []);
  });

  test('the recent list holds 100 at most, the newest', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    for (let i = 0; i < MAX_RECENT + 30; i += 1) {
      void queue.add(event(START + i));
    }
    for (let sent = 0; sent < MAX_RECENT + 30; sent += 25) {
      await queue.done(await queue.next(25, START + 200), { sent: true });
    }
    const recent = queue.recent();
    assert.equal(recent.length, MAX_RECENT);
    assert.equal(recent[0].at, START + 30);
    assert.equal(recent[MAX_RECENT - 1].at, START + MAX_RECENT + 29);
    assert.equal(lines(dir, RECENT_FILE).length, MAX_RECENT);
  });

  test('the recent list handed out is a copy', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    await queue.add(event());
    await queue.done(await queue.next(25, START), { sent: true });
    queue.recent()[0].params.via = 'changed';
    assert.equal(queue.recent()[0].params.via, 'hotkey');
  });

  test('a batch is taken out by which events it holds', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    for (let i = 0; i < MAX_QUEUED; i += 1) void queue.add(event(START + i));
    const batch = await queue.next(25, START + MAX_QUEUED);
    // Ten more arrive while the batch is out, pushing its first ten off.
    for (let i = 0; i < 10; i += 1) {
      void queue.add(event(START + MAX_QUEUED + i));
    }
    await queue.done(batch, { sent: true });
    assert.equal(queue.size(), MAX_QUEUED - 15);
    assert.equal(queue.oldest(), START + 25);
    // Only the fifteen that were still waiting count as sent now.
    assert.equal(queue.recent().length, 15);
  });
});

describe('turning sharing off', () => {
  test('clearing deletes both files and forgets everything', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    for (let i = 0; i < 3; i += 1) await queue.add(event(START + i));
    await queue.done(await queue.next(1, START + 3), { sent: true });
    assert.deepEqual(readdirSync(dir).sort(), [QUEUE_FILE, RECENT_FILE]);

    await queue.clear();
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(queue.size(), 0);
    assert.equal(queue.oldest(), null);
    assert.deepEqual(queue.recent(), []);
  });

  test('nothing is kept after clearing, even what was on its way', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    await queue.add(event());
    const batch = await queue.next(25, START);

    // Not awaited: an add and the answer to a request arrive while the
    // files are being deleted.
    const early = queue.add(event(START + 1));
    const cleared = queue.clear();
    const late = queue.add(event(START + 2));
    const answered = queue.done(batch, { sent: true });
    await Promise.all([early, cleared, late, answered]);

    assert.deepEqual(readdirSync(dir), []);
    assert.equal(queue.size(), 0);
    assert.deepEqual(queue.recent(), []);
  });

  test('it can be opened again after, and starts empty', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    await queue.add(event());
    await queue.clear();
    await queue.open(START);
    assert.equal(queue.size(), 0);
    await queue.add(event(START + 1));
    assert.equal(lines(dir, QUEUE_FILE).length, 1);
  });

  test('the usage folder is never made again by the queue', async () => {
    const dir = fresh();
    const queue = createUsageQueue({ dir });
    await queue.open(START);
    rmSync(dir, { recursive: true });
    await queue.add(event());
    await queue.done(await queue.next(25, START), { sent: true });
    await queue.add(event(START + 1));
    assert.equal(existsSync(dir), false);
    // The event is still sent from memory.
    assert.equal(queue.size(), 1);
  });
});
