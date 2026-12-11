// SPDX-License-Identifier: GPL-3.0-or-later
// The core's busy file: absent while nothing is queued or running, written
// whole as the count changes and only then, holding nothing but the pid and
// the count, removed when the count falls to 0, as the core stops and as it
// starts; another core's file is never removed; and a write that fails is
// logged once and never reaches the queue.

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { defineOptions } from '../../../shared/tools';
import { CoreLife, type LifeDeps } from '../../../src/lifecycle';
import {
  BUSY_FILE,
  BusyFile,
  busyPid,
  busyStep,
  busyText,
} from '../../../src/lifecycle/busy';
import { localOwner } from '../../../shared/core/owner';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'core-busy-')));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const fresh = () => {
  const dir = path.join(root, `case-${(made += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const PID = 4242;

function busyIn(dir: string, pid = PID) {
  const logged: string[] = [];
  const busy = new BusyFile({ dir, pid, log: (line) => logged.push(line) });
  const read = () =>
    existsSync(busy.file) ? JSON.parse(readFileSync(busy.file, 'utf8')) : null;
  return { busy, logged, read };
}

describe('what the busy file says', () => {
  test('written as the count changes from 0 or to another, removed at 0', () => {
    assert.deepEqual(busyStep(0, 1, PID), {
      kind: 'write',
      busy: { pid: PID, jobs: 1 },
    });
    assert.deepEqual(busyStep(1, 3, PID), {
      kind: 'write',
      busy: { pid: PID, jobs: 3 },
    });
    assert.deepEqual(busyStep(3, 2, PID), {
      kind: 'write',
      busy: { pid: PID, jobs: 2 },
    });
    assert.deepEqual(busyStep(2, 0, PID), { kind: 'remove' });
  });

  test('nothing is done while the count stays the same', () => {
    assert.deepEqual(busyStep(0, 0, PID), { kind: 'none' });
    assert.deepEqual(busyStep(2, 2, PID), { kind: 'none' });
  });

  test('a count that isn’t a whole number of 0 or more is taken as 0', () => {
    for (const odd of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(busyStep(2, odd, PID), { kind: 'remove' }, String(odd));
      assert.deepEqual(busyStep(0, odd, PID), { kind: 'none' }, String(odd));
    }
  });

  test('holds the pid and the count and nothing else', () => {
    const text = busyText({ pid: PID, jobs: 2 });
    assert.deepEqual(Object.keys(JSON.parse(text)), ['pid', 'jobs']);
    assert.equal(text, '{"pid":4242,"jobs":2}\n');
  });

  test('the pid is read back only when it is one', () => {
    assert.equal(busyPid('{"pid":12,"jobs":1}'), 12);
    for (const text of ['', 'null', '{"pid":"12"}', '{"pid":0}', '[1]', '{']) {
      assert.equal(busyPid(text), null, text);
    }
  });
});

describe('the busy file on disk', () => {
  test('is absent when nothing is under way at the start', () => {
    const dir = fresh();
    const { busy } = busyIn(dir);
    busy.open();
    busy.set(0);
    assert.ok(!existsSync(busy.file));
    assert.deepEqual(readdirSync(dir), []);
  });

  test('follows the count, written whole, readable by anything of the person’s', () => {
    const dir = fresh();
    const { busy, read } = busyIn(dir);
    busy.open();
    busy.set(1);
    assert.deepEqual(read(), { pid: PID, jobs: 1 });
    assert.equal(statSync(busy.file).mode & 0o777, 0o644);
    busy.set(3);
    assert.deepEqual(read(), { pid: PID, jobs: 3 });
    busy.set(2);
    assert.deepEqual(read(), { pid: PID, jobs: 2 });
    // No temporary file is left beside it.
    assert.deepEqual(readdirSync(dir), [BUSY_FILE]);
    busy.set(0);
    assert.ok(!existsSync(busy.file));
    assert.deepEqual(readdirSync(dir), []);
  });

  test('is written only when the count changes', () => {
    const dir = fresh();
    const { busy } = busyIn(dir);
    busy.open();
    busy.set(2);
    // Something else's text in its place stays until the count changes.
    writeFileSync(busy.file, 'kept');
    busy.set(2);
    assert.equal(readFileSync(busy.file, 'utf8'), 'kept');
    busy.set(1);
    assert.notEqual(readFileSync(busy.file, 'utf8'), 'kept');
  });

  test('a stale file, and a half-written one, are removed as it opens', () => {
    const dir = fresh();
    writeFileSync(path.join(dir, BUSY_FILE), '{"pid":1,"jobs":5}\n');
    writeFileSync(path.join(dir, `${BUSY_FILE}.99.partial`), '{"pi');
    writeFileSync(path.join(dir, 'settings.json'), '{}');
    const { busy } = busyIn(dir);
    busy.open();
    assert.deepEqual(readdirSync(dir), ['settings.json']);
  });

  test('does nothing before it opens: another core may own the file', () => {
    const dir = fresh();
    writeFileSync(path.join(dir, BUSY_FILE), '{"pid":1,"jobs":5}\n');
    const { busy } = busyIn(dir);
    busy.set(2);
    busy.close();
    assert.equal(
      readFileSync(path.join(dir, BUSY_FILE), 'utf8'),
      '{"pid":1,"jobs":5}\n',
    );
  });

  test('is removed as the core stops, and never written again', () => {
    const dir = fresh();
    const { busy } = busyIn(dir);
    busy.open();
    busy.set(2);
    busy.close();
    assert.ok(!existsSync(busy.file));
    busy.set(1);
    busy.open();
    assert.ok(!existsSync(busy.file));
    assert.deepEqual(readdirSync(dir), []);
  });

  test('one another core wrote since is left to that core', () => {
    const dir = fresh();
    const { busy } = busyIn(dir);
    busy.open();
    busy.set(2);
    writeFileSync(busy.file, '{"pid":5151,"jobs":1}\n');
    busy.close();
    assert.equal(readFileSync(busy.file, 'utf8'), '{"pid":5151,"jobs":1}\n');
  });

  test('never writes through a link left where its temporary file goes', () => {
    const dir = fresh();
    const elsewhere = path.join(fresh(), 'someone-elses-file');
    writeFileSync(elsewhere, 'theirs');
    const { busy, read } = busyIn(dir);
    busy.open();
    symlinkSync(elsewhere, `${busy.file}.${PID}.partial`);
    busy.set(1);
    assert.equal(readFileSync(elsewhere, 'utf8'), 'theirs');
    assert.deepEqual(read(), { pid: PID, jobs: 1 });
  });

  test('a write that fails is logged once and doesn’t throw', () => {
    const dir = fresh();
    const { busy, logged } = busyIn(dir);
    busy.open();
    rmSync(dir, { recursive: true });
    assert.doesNotThrow(() => {
      busy.set(1);
      busy.set(2);
      busy.set(0);
      busy.set(3);
    });
    assert.equal(logged.length, 1);
    assert.match(logged[0], /couldn’t be written/);
    assert.doesNotMatch(logged[0], new RegExp(root));
    // Once the folder is back, it works again, and says so again if it
    // fails again.
    mkdirSync(dir);
    busy.set(1);
    assert.ok(existsSync(busy.file));
    rmSync(dir, { recursive: true });
    busy.set(4);
    assert.equal(logged.length, 2);
    assert.doesNotThrow(() => busy.close());
  });
});

describe('the busy file as the queue runs', () => {
  /** A queue whose runs wait until finished, failed or cancelled, with the
   *  core's life listening to it and keeping the busy file. */
  function queueWithBusy(dir: string, busyDep?: (jobs: number) => void) {
    const ends = new Map<string, (failed: boolean) => void>();
    let started = 0;
    const handler: ToolHandler = {
      options: defineOptions({}),
      run: (context) =>
        new Promise<void>((resolve, reject) => {
          const id = `run-${(started += 1)}`;
          ends.set(id, (failed) =>
            failed ? reject(new Error('It broke.')) : resolve(),
          );
          context.signal.addEventListener('abort', () =>
            reject(new Error('Cancelled')),
          );
        }),
    };
    const out = path.join(dir, 'out');
    mkdirSync(out);
    const queue = new ToolQueue({
      handlers: new Map([['compress-images', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => out,
      concurrency: 1,
    });
    const input = path.join(dir, 'photo.png');
    writeFileSync(input, 'picture');
    const data = path.join(dir, 'data');
    mkdirSync(data);
    const { busy, logged, read } = busyIn(data, process.pid);
    busy.open();
    const life = new CoreLife({
      version: '1.0.0',
      pid: process.pid,
      now: () => 0,
      memory: () => 0,
      queue,
      downloads: { list: () => [], on: () => {} },
      toolName: () => 'Compress Images',
      ownRuns: localOwner(99),
      clients: () => [],
      checkFeed: async () => {},
      refreshMac: () => {},
      onWake: () => {},
      every: () => () => {},
      signals: { on: () => {}, off: () => {} },
      quit: () => {},
      relaunch: () => {},
      note: () => ({ on: () => {}, show: () => {} }),
      showInApp: () => {},
      openApp: () => {},
      busy: busyDep ?? ((jobs) => busy.set(jobs)),
      log: (line) => logged.push(line),
    } satisfies LifeDeps);
    const run = () =>
      queue.run(
        'compress-images',
        { files: [input], links: [], values: {} },
        { owner: localOwner(3), by: { kind: 'app' } },
      )[0];
    const settle = async () => {
      for (let n = 0; n < 5; n += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    return { queue, life, busy, logged, read, run, ends, settle };
  }

  test('written as a job is queued, following queued and running jobs, removed when the last ends', async () => {
    const { queue, read, run, ends, settle, busy } = queueWithBusy(fresh());
    assert.equal(read(), null);
    const first = run();
    assert.deepEqual(read(), { pid: process.pid, jobs: 1 });
    const second = run();
    const third = run();
    await settle();
    assert.deepEqual(read(), { pid: process.pid, jobs: 3 });
    assert.equal(
      queue.underWay().length,
      3,
      'queued and running jobs are both counted',
    );
    // Done.
    ends.get('run-1')?.(false);
    await settle();
    assert.equal(
      queue.list().find((job) => job.id === first.id)?.status,
      'done',
    );
    assert.deepEqual(read(), { pid: process.pid, jobs: 2 });
    // Cancelled.
    queue.cancel(third.id);
    await settle();
    assert.deepEqual(read(), { pid: process.pid, jobs: 1 });
    // Failed: the last, so the file goes.
    ends.get('run-2')?.(true);
    await settle();
    assert.equal(
      queue.list().find((job) => job.id === second.id)?.status,
      'failed',
    );
    assert.equal(read(), null);
    assert.ok(!existsSync(busy.file));
  });

  test('a failing write, or one that throws, never reaches the queue', async () => {
    const dir = fresh();
    const { queue, run, ends, settle, logged } = queueWithBusy(dir, () => {
      throw new Error('disk full');
    });
    assert.doesNotThrow(() => run());
    await settle();
    ends.get('run-1')?.(false);
    await settle();
    assert.equal(queue.list()[0]?.status, 'done');
    assert.ok(logged.some((line) => /busy failed/.test(line)));

    // And a real write into a folder that has gone.
    const gone = queueWithBusy(fresh());
    rmSync(path.dirname(gone.busy.file), { recursive: true });
    assert.doesNotThrow(() => gone.run());
    await gone.settle();
    gone.ends.get('run-1')?.(false);
    await gone.settle();
    assert.equal(gone.queue.list()[0]?.status, 'done');
    assert.equal(
      gone.logged.filter((line) => /couldn’t be written/.test(line)).length,
      1,
    );
  });
});
