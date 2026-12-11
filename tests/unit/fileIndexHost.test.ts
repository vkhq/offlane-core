// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  FileIndexHost,
  type FileIndexHostDeps,
  type IndexWorker,
} from '../../src/launcher/fileIndex/host';
import type { IndexReading } from '../../src/launcher/fileIndex/reader';
import type { Clock } from '../../src/launcher/scheduler';
import {
  ACCESS_LOST_NOTE,
  type FileIndexProgress,
  NO_INDEX_NOTE,
  NOTHING_YET,
  START_DELAY_MS,
} from '../../shared/launcher/fileIndex';
import { type FileCandidate, foldName } from '../../shared/launcher/fileRank';

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function newDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'olx-host-')));
  made.push(dir);
  return dir;
}

function fakeClock(): Clock & { advance(ms: number): void } {
  let now = 1_000_000;
  let waits: { at: number; run: () => void }[] = [];
  return {
    now: () => now,
    wait(ms, then) {
      const one = { at: now + ms, run: then };
      waits.push(one);
      return () => {
        waits = waits.filter((other) => other !== one);
      };
    },
    advance(ms) {
      now += ms;
      const due = waits.filter((one) => one.at <= now);
      waits = waits.filter((one) => one.at > now);
      for (const one of due) one.run();
    },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

const candidate = (filePath: string): FileCandidate => {
  const name = path.basename(filePath);
  return {
    path: filePath,
    name,
    key: foldName(name),
    dir: path.dirname(filePath),
    folder: false,
    mtime: 1,
  };
};

/** A host over a fake worker and reader, recording what each was asked. */
function host({
  asked: askedAtFirst = true,
  ...extra
}: Partial<Omit<FileIndexHostDeps, 'asked'>> & { asked?: boolean } = {}) {
  const log: string[] = [];
  const clock = fakeClock();
  let asked = askedAtFirst;
  let hadFullDisk = false;
  let report: (progress: FileIndexProgress) => void = () => {};
  const worker: IndexWorker = {
    start: async () => {
      log.push('start');
      return true;
    },
    lookAgain: () => void log.push('lookAgain'),
    foldersChanged: () => void log.push('foldersChanged'),
    stop: async () => void log.push('stop'),
    erase: async () => void log.push('erase'),
  };
  let opened = 0;
  const reader = (answers: 'current' | 'older'): IndexReading => ({
    answers,
    search: () => ({ found: [candidate('/Users/me/plan.txt')], capped: false }),
    newest: () => [candidate('/Users/me/plan.txt')],
    close: () => void log.push(`close ${answers}`),
  });
  let answers: 'current' | 'older' = 'current';
  const index = new FileIndexHost({
    dir: '/nowhere',
    home: '/Users/me',
    folders: () => [],
    asked: () => asked,
    hadFullDisk: () => hadFullDisk,
    sawFullDisk: () => {
      hadFullDisk = true;
    },
    makeWorker: (tell) => {
      log.push('made');
      report = tell;
      return worker;
    },
    checkAccess: async () => true,
    openReader: () => {
      opened += 1;
      log.push(`open ${answers}`);
      return reader(answers);
    },
    clock,
    ...extra,
  });
  return {
    index,
    log,
    clock,
    report: (progress: Partial<FileIndexProgress>) =>
      report({ ...NOTHING_YET, ...progress }),
    setAsked: (value: boolean) => {
      asked = value;
    },
    setHadFullDisk: (value: boolean) => {
      hadFullDisk = value;
    },
    setAnswers: (value: 'current' | 'older') => {
      answers = value;
    },
    opened: () => opened,
  };
}

describe('the file index before it is asked for', () => {
  test('nothing is started, made or read, and the view says how to turn it on', async () => {
    const { index, log, clock, opened } = host({ asked: false });
    await index.sync(true);
    clock.advance(START_DELAY_MS * 10);
    await index.sync(true, true);
    await index.lookAgain();
    assert.deepEqual(index.search('plan', null), { found: [], capped: false });
    assert.deepEqual(index.newest(10, null), []);
    assert.deepEqual(log, []);
    assert.equal(opened(), 0);
    assert.equal(index.note(false), NO_INDEX_NOTE);
    const status = index.status();
    assert.equal(status.asked, false);
    assert.equal(status.state, 'off');
  });

  test('with the real reader, no file is made in its folder', () => {
    const dir = newDir();
    const index = new FileIndexHost({
      dir,
      home: '/Users/me',
      folders: () => [],
      asked: () => true,
      hadFullDisk: () => false,
      sawFullDisk: () => {},
      makeWorker: () => {
        throw new Error('not started');
      },
    });
    assert.deepEqual(index.search('plan', null).found, []);
    assert.deepEqual(index.newest(5, null), []);
    assert.deepEqual(readdirSync(dir), []);
  });
});

describe('starting the file index', () => {
  test(`waits ${START_DELAY_MS / 1000} s after the core starts`, async () => {
    const { index, log, clock } = host();
    await index.sync(true);
    assert.deepEqual(log, []);
    assert.equal(index.status().state, 'starting');
    clock.advance(START_DELAY_MS - 1);
    assert.deepEqual(log, []);
    clock.advance(1);
    await settle();
    assert.deepEqual(log, ['made', 'start']);
    // Asked again: it is running already.
    await index.sync(true);
    assert.deepEqual(log, ['made', 'start']);
  });

  test('turned on by the person, it starts at once', async () => {
    const { index, log } = host();
    await index.sync(true, true);
    assert.deepEqual(log, ['made', 'start']);
  });

  test('the launcher turned off before the delay ends: never started', async () => {
    const { index, log, clock } = host();
    await index.sync(true);
    await index.sync(false);
    clock.advance(START_DELAY_MS);
    await settle();
    assert.deepEqual(log, []);
  });

  test('turned off, the worker stops; searches still read what was listed', async () => {
    const { index, log } = host();
    await index.sync(true, true);
    await index.sync(false);
    assert.deepEqual(log, ['made', 'start', 'stop']);
    assert.equal(index.search('plan', null).found.length, 1);
  });

  test('the core stopping stops the worker, so it can save where it is', async () => {
    const { index, log } = host();
    await index.sync(true, true);
    index.search('plan', null);
    await index.stop();
    assert.deepEqual(log, [
      'made',
      'start',
      'open current',
      'close current',
      'stop',
    ]);
  });

  test('looking again starts it at once if it isn’t running', async () => {
    const { index, log } = host();
    await index.sync(true);
    await index.lookAgain();
    assert.deepEqual(log, ['made', 'start']);
    await index.lookAgain();
    assert.deepEqual(log, ['made', 'start', 'lookAgain']);
  });
});

describe('Full Disk Access', () => {
  test('checked at each start, and noted when it is on', async () => {
    let checks = 0;
    const { index, setHadFullDisk } = host({
      checkAccess: async () => {
        checks += 1;
        return true;
      },
    });
    setHadFullDisk(false);
    await index.sync(true, true);
    await settle();
    await index.sync(false);
    await index.sync(true, true);
    await settle();
    assert.equal(checks, 2);
    assert.equal(index.status().fullDiskAccess, true);
    assert.equal(index.status().accessLost, false);
  });

  test('taken away, the index is kept, and the view says so in one line', async () => {
    const { index, log, setHadFullDisk } = host({
      checkAccess: async () => false,
    });
    setHadFullDisk(true);
    await index.sync(true, true);
    await settle();
    const status = index.status();
    assert.equal(status.fullDiskAccess, false);
    assert.equal(status.accessLost, true);
    assert.equal(index.note(false), ACCESS_LOST_NOTE);
    assert.ok(!log.includes('erase'));
    assert.equal(index.search('plan', null).found.length, 1);
  });

  test('never had, its absence is no loss', async () => {
    const { index } = host({ checkAccess: async () => false });
    await index.sync(true, true);
    await settle();
    assert.equal(index.status().accessLost, false);
    assert.equal(index.note(false), undefined);
  });
});

describe('what the worker reports', () => {
  test('the first look’s count goes to the view and to Settings', async () => {
    const { index, report } = host();
    await index.sync(true, true);
    report({
      state: 'looking',
      files: 48210,
      firstLook: true,
      answers: 'current',
    });
    assert.equal(index.note(false), 'Listing your files… 48,210 so far');
    assert.equal(index.status().files, 48210);
    assert.equal(index.status().firstLook, true);
    report({ state: 'ready', files: 50000, answers: 'current' });
    assert.equal(index.note(false), undefined);
  });

  test('the file that answers changed: it is opened afresh', async () => {
    const { index, log, report, setAnswers } = host();
    await index.sync(true, true);
    report({ state: 'converting', answers: 'older' });
    setAnswers('older');
    index.search('plan', null);
    setAnswers('current');
    report({ state: 'looking', answers: 'current' });
    index.search('plan', null);
    assert.deepEqual(log, [
      'made',
      'start',
      'open older',
      'close older',
      'open current',
    ]);
  });
});

describe('deleting the file index', () => {
  test('the read connection is closed first, then the worker deletes it all', async () => {
    const { index, log, report } = host();
    await index.sync(true, true);
    index.search('plan', null);
    report({ state: 'ready', files: 10, answers: 'current' });
    await index.erase();
    assert.deepEqual(log, [
      'made',
      'start',
      'open current',
      'close current',
      'erase',
    ]);
    assert.equal(index.status().files, 0);
  });

  test('while it deletes, nothing opens it', async () => {
    let release: () => void = () => {};
    const { index, log } = host();
    await index.sync(true, true);
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = (index as unknown as { worker: IndexWorker }).worker;
    worker.erase = async () => {
      log.push('erase');
      await waiting;
    };
    const erasing = index.erase();
    assert.deepEqual(index.search('plan', null).found, []);
    release();
    await erasing;
    assert.ok(!log.includes('open current'));
  });
});

describe('an index left behind', () => {
  test('not asked for, what is left is deleted by the worker as the core starts, once', async () => {
    const dir = newDir();
    writeFileSync(path.join(dir, 'file-index-2.db'), '');
    writeFileSync(path.join(dir, 'file-index-2.db-wal'), '');
    const { index, log } = host({ asked: false, dir });
    await index.sync(true);
    assert.deepEqual(log, ['made', 'erase']);
    await index.sync(false);
    assert.deepEqual(log, ['made', 'erase']);
  });

  test('nothing left, no worker is made', async () => {
    const dir = newDir();
    writeFileSync(path.join(dir, 'launcher.json'), '{}');
    const { index, log } = host({ asked: false, dir });
    await index.sync(true);
    assert.deepEqual(log, []);
  });

  test('asked for, it is kept', async () => {
    const dir = newDir();
    writeFileSync(path.join(dir, 'file-index-2.db'), '');
    const { index, log } = host({ dir });
    await index.sync(true, true);
    assert.deepEqual(log, ['made', 'start']);
  });
});
