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
  PREPARING_TITLE,
  preparingItem,
  preparingLine,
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
    clock.advance(60_000);
    await settle();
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
  test('starts on the turn after the core’s own start, with no wait', async () => {
    const { index, log, clock } = host();
    await index.sync(true);
    // Not while the core starts: whatever called it finishes first.
    assert.deepEqual(log, []);
    assert.equal(index.status().state, 'starting');
    clock.advance(0);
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

  test('the launcher turned off before that turn: never started', async () => {
    const { index, log, clock } = host();
    await index.sync(true);
    await index.sync(false);
    clock.advance(0);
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

describe('Settings told as the index changes', () => {
  /** A host whose Settings tellings and log lines are counted: each
   *  telling notes how the index stood when it was made. */
  function watched(
    extra: Partial<Omit<FileIndexHostDeps, 'asked'>> & { asked?: boolean } = {},
  ) {
    const told: { state: string; files: number; accessLost: boolean }[] = [];
    const lines: string[] = [];
    let made: ReturnType<typeof host> | null = null;
    made = host({
      changed: () => {
        const status = made?.index.status();
        if (status) {
          told.push({
            state: status.state,
            files: status.files,
            accessLost: status.accessLost,
          });
        }
      },
      log: (line) => void lines.push(line),
      ...extra,
    });
    return { ...made, told, lines };
  }

  test('a look’s count at most once a second, and the last always told', async () => {
    const { index, report, clock, told } = watched();
    await index.sync(true, true);
    await settle();
    // Full Disk Access, found on as it started.
    told.length = 0;
    report({ state: 'looking', firstLook: true, answers: 'current' });
    assert.equal(told.length, 1);
    for (let files = 1000; files <= 5000; files += 1000) {
      clock.advance(200);
      report({
        state: 'looking',
        files,
        firstLook: true,
        answers: 'current',
      });
    }
    // 1,000 ms after the first telling, with the count reached by then;
    // the count that came at that same moment waits for the next turn.
    assert.deepEqual(told.at(-1), {
      state: 'looking',
      files: 4000,
      accessLost: false,
    });
    assert.equal(told.length, 2);
    clock.advance(999);
    assert.equal(told.length, 2);
    clock.advance(1);
    assert.equal(told.length, 3);
    assert.equal(told.at(-1)?.files, 5000);
    // Nothing more changed: nothing more told.
    clock.advance(5000);
    assert.equal(told.length, 3);
  });

  test('while it only watches, counts are told every ten seconds at most', async () => {
    const { index, report, clock, told } = watched();
    await index.sync(true, true);
    await settle();
    report({ state: 'ready', files: 100, answers: 'current' });
    told.length = 0;
    for (let files = 101; files <= 110; files += 1) {
      clock.advance(1000);
      report({ state: 'ready', files, answers: 'current' });
    }
    // Ten seconds after the state was told, with the count by then; the
    // last count, ten seconds after that.
    assert.deepEqual(
      told.map(({ files }) => files),
      [109],
    );
    clock.advance(9999);
    assert.equal(told.length, 1);
    clock.advance(1);
    assert.deepEqual(
      told.map(({ files }) => files),
      [109, 110],
    );
  });

  test('a new state is told at once, even straight after a count', async () => {
    const { index, report, clock, told } = watched();
    await index.sync(true, true);
    await settle();
    told.length = 0;
    report({ state: 'looking', files: 10, answers: 'current' });
    report({ state: 'looking', files: 20, answers: 'current' });
    report({ state: 'ready', files: 30, answers: 'current' });
    assert.deepEqual(
      told.map(({ state, files }) => `${state} ${files}`),
      ['looking 10', 'ready 30'],
    );
    // The count held back was told with the state: nothing follows.
    clock.advance(2000);
    assert.equal(told.length, 2);
  });

  test('access lost is told as soon as it is found', async () => {
    const { index, told, setHadFullDisk } = watched({
      checkAccess: async () => false,
    });
    setHadFullDisk(true);
    await index.sync(true, true);
    await settle();
    assert.equal(told.at(-1)?.accessLost, true);
  });

  test('access still on, as before, tells nothing new', async () => {
    const { index, told, setHadFullDisk } = watched();
    setHadFullDisk(true);
    await index.sync(true, true);
    await settle();
    // Found on: a change from not yet known, told once.
    assert.equal(told.length, 1);
    await index.sync(false);
    await index.sync(true, true);
    await settle();
    assert.ok(told.every(({ accessLost }) => !accessLost));
  });

  test('an index on disk: its size is told as soon as it is measured', async () => {
    const sizes: number[] = [];
    const { index, report, clock } = watched({
      changed: () => void sizes.push(index.status().bytes),
    });
    await index.sync(true, true);
    await settle();
    // Started over what was listed before: the counts come at once, the
    // size a moment later, measured off the start's path.
    report({ state: 'ready', files: 92_749, answers: 'current' });
    assert.equal(sizes.at(-1), 0);
    clock.advance(100);
    report({
      state: 'ready',
      files: 92_749,
      bytes: 26 * 1024 ** 2,
      answers: 'current',
    });
    // Told without waiting for the next telling's turn.
    assert.equal(sizes.at(-1), 26 * 1024 ** 2);
    // A size that changes after that waits its turn, as counts do.
    const told = sizes.length;
    clock.advance(100);
    report({
      state: 'ready',
      files: 92_750,
      bytes: 27 * 1024 ** 2,
      answers: 'current',
    });
    assert.equal(sizes.length, told);
    clock.advance(10_000);
    assert.equal(sizes.at(-1), 27 * 1024 ** 2);
  });

  test('the wait before the index starts, and failing, are told', async () => {
    const { index, report, told, clock } = watched({
      checkAccess: async () => null,
    });
    await index.sync(true);
    assert.equal(told.at(-1)?.state, 'starting');
    clock.advance(0);
    await settle();
    report({ state: 'failed', message: 'The file index stopped working.' });
    assert.equal(told.at(-1)?.state, 'failed');
  });

  test('looking again, and deleting, are told', async () => {
    const { index, report, told, lines } = watched();
    await index.sync(true, true);
    await settle();
    report({ state: 'ready', files: 10, answers: 'current' });
    const before = told.length;
    await index.lookAgain();
    report({ state: 'looking', files: 10, answers: 'current' });
    assert.equal(told.at(-1)?.state, 'looking');
    await index.erase();
    assert.ok(told.length > before + 1);
    assert.deepEqual(told.at(-1), {
      state: 'off',
      files: 0,
      accessLost: false,
    });
    assert.equal(lines.at(-1), 'File index: deleted');
  });

  test('a delete that fails isn’t logged as done', async () => {
    const lines: string[] = [];
    const { index } = host({
      makeWorker: () => ({
        start: async () => true,
        lookAgain: () => {},
        foldersChanged: () => {},
        stop: async () => {},
        erase: async () => {
          throw new Error('Not deleted');
        },
      }),
      log: (line) => void lines.push(line),
    });
    await index.sync(true, true);
    await assert.rejects(index.erase());
    assert.deepEqual(lines, []);
  });

  test('never asked for: nothing told as the launcher turns on and off', async () => {
    const { index, told } = watched({ asked: false });
    await index.sync(true);
    await index.sync(false);
    await index.sync(true);
    assert.deepEqual(told, []);
  });

  test('nothing told once the core stops, not even a count held back', async () => {
    const { index, report, clock, told } = watched();
    await index.sync(true, true);
    await settle();
    report({ state: 'looking', files: 1, answers: 'current' });
    report({ state: 'looking', files: 2, answers: 'current' });
    const before = told.length;
    await index.stop();
    clock.advance(5000);
    assert.equal(told.length, before);
  });

  test('a look’s start and end in the log, with counts and its time', async () => {
    const { index, report, clock, lines } = watched();
    await index.sync(true, true);
    await settle();
    report({ state: 'looking', firstLook: true, answers: 'current' });
    clock.advance(4600);
    report({
      state: 'looking',
      files: 90_000,
      firstLook: true,
      answers: 'current',
    });
    report({
      state: 'ready',
      files: 92_735,
      unreadable: 0,
      answers: 'current',
    });
    report({ state: 'looking', files: 92_735, answers: 'current' });
    clock.advance(300);
    report({
      state: 'ready',
      files: 92_736,
      unreadable: 2,
      answers: 'current',
    });
    assert.deepEqual(lines, [
      'File index: looking (first look)',
      'File index: looked, 92,735 listed in 4.6 s, 0 folders unreadable',
      'File index: looking again',
      'File index: looked, 92,736 listed in 0.3 s, 2 folders unreadable',
    ]);
  });

  test('a Settings page that throws doesn’t stop the index', async () => {
    const { index, report } = host({
      changed: () => {
        throw new Error('gone');
      },
    });
    await index.sync(true, true);
    await settle();
    report({ state: 'looking', files: 5, answers: 'current' });
    assert.equal(index.status().files, 5);
  });
});

describe('“Preparing Offlane” in main search', () => {
  test('said with the count while the first look runs, and gone as it ends', async () => {
    const { index, report } = host();
    await index.sync(true, true);
    assert.equal(index.preparing(), null);
    report({ state: 'looking', firstLook: true, files: 0 });
    assert.deepEqual(index.preparing(), { files: 0 });
    report({ state: 'looking', firstLook: true, files: 34_000 });
    assert.deepEqual(index.preparing(), { files: 34_000 });
    report({ state: 'ready', files: 92_735, answers: 'current' });
    assert.equal(index.preparing(), null);
  });

  test('said for a look the person asked for, until it ends', async () => {
    const { index, report } = host();
    await index.sync(true, true);
    report({ state: 'ready', files: 10, answers: 'current' });
    await index.lookAgain();
    // Not yet looking, as the worker may say it is ready once more first:
    // nothing is said, and the look still counts as asked for.
    assert.equal(index.preparing(), null);
    report({ state: 'ready', files: 10, answers: 'current' });
    report({ state: 'looking', files: 10, answers: 'current' });
    assert.deepEqual(index.preparing(), { files: 10 });
    report({ state: 'ready', files: 12, answers: 'current' });
    assert.equal(index.preparing(), null);
    // The next look, by the index itself, isn't said.
    report({ state: 'looking', files: 12, answers: 'current' });
    assert.equal(index.preparing(), null);
  });

  test('asked while the index looks by itself: said until the look after it ends', async () => {
    const { index, report } = host();
    await index.sync(true, true);
    report({ state: 'looking', files: 500, answers: 'current' });
    await index.lookAgain();
    assert.deepEqual(index.preparing(), { files: 500 });
    // The worker ends that look and starts the one asked for.
    report({ state: 'ready', files: 510, answers: 'current' });
    report({ state: 'looking', files: 510, answers: 'current' });
    assert.deepEqual(index.preparing(), { files: 510 });
    report({ state: 'ready', files: 520, answers: 'current' });
    assert.equal(index.preparing(), null);
  });

  test('a look the index makes by itself isn’t said', async () => {
    const { index, report } = host();
    await index.sync(true, true);
    report({ state: 'looking', files: 500, answers: 'current' });
    assert.equal(index.preparing(), null);
  });

  test('never asked for, turned off, stopped or deleted: nothing is said', async () => {
    const none = host({ asked: false });
    await none.index.sync(true, true);
    assert.equal(none.index.preparing(), null);

    const { index, report } = host();
    await index.sync(true, true);
    report({ state: 'looking', firstLook: true, files: 5 });
    await index.sync(false);
    assert.equal(index.preparing(), null);

    await index.sync(true, true);
    await index.lookAgain();
    report({ state: 'looking', files: 5, answers: 'current' });
    await index.stop();
    assert.equal(index.preparing(), null);

    const deleting = host();
    await deleting.index.sync(true, true);
    deleting.report({ state: 'looking', firstLook: true, files: 5 });
    await deleting.index.erase();
    assert.equal(deleting.index.preparing(), null);
  });

  test('waiting for disk space, or making the index from an older one, isn’t a look', () => {
    for (const state of ['waiting', 'converting', 'starting'] as const) {
      assert.equal(
        preparingItem({ ...NOTHING_YET, state, firstLook: true }, true),
        null,
      );
    }
  });

  test('its words', () => {
    assert.equal(PREPARING_TITLE, 'Preparing Offlane…');
    assert.equal(preparingLine(34_000), 'Listing your files · 34,000 so far');
    assert.equal(preparingLine(1), 'Listing your files · 1 so far');
  });
});

describe('the worker told of Full Disk Access', () => {
  /** A host whose worker notes the access it was told of. */
  function told(access: () => Promise<boolean | null>) {
    const said: string[] = [];
    const worker: IndexWorker = {
      start: async (fullDisk) => {
        said.push(`start ${fullDisk}`);
        return true;
      },
      lookAgain: (fullDisk) => void said.push(`lookAgain ${fullDisk}`),
      foldersChanged: () => {},
      stop: async () => void said.push('stop'),
      erase: async () => void said.push('erase'),
    };
    const { index } = host({
      makeWorker: () => worker,
      checkAccess: access,
    });
    return { index, said };
  }

  test('as found at the start: only a plain yes lets it look into the media libraries', async () => {
    for (const [found, fullDisk] of [
      [true, true],
      [false, false],
      [null, false],
    ] as const) {
      const { index, said } = told(async () => found);
      await index.sync(true, true);
      assert.deepEqual(said, [`start ${fullDisk}`], String(found));
      assert.equal(index.status().fullDiskAccess, found);
    }
    // A check that fails is no access either.
    const { index, said } = told(async () => {
      throw new Error('unreadable');
    });
    await index.sync(true, true);
    assert.deepEqual(said, ['start false']);
    assert.equal(index.status().fullDiskAccess, null);
  });

  test('Look Again checks again, so access given since is followed', async () => {
    let access: boolean | null = false;
    const { index, said } = told(async () => access);
    await index.sync(true, true);
    access = true;
    await index.lookAgain();
    assert.deepEqual(said, ['start false', 'lookAgain true']);
    assert.equal(index.status().fullDiskAccess, true);
    access = false;
    await index.lookAgain();
    assert.deepEqual(said.at(-1), 'lookAgain false');
    assert.equal(index.status().accessLost, true);
  });

  test('stopped while access is checked, the worker isn’t started', async () => {
    let answer: (found: boolean) => void = () => {};
    const { index, said } = told(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const starting = index.sync(true, true);
    await settle();
    await index.sync(false);
    answer(true);
    await starting;
    assert.deepEqual(said, ['stop']);
  });
});
