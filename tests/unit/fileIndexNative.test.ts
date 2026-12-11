// SPDX-License-Identifier: GPL-3.0-or-later
// The file index's native part as its process uses it, against a fake of
// what file_index.node exports: folders read in bulk, with the slower way
// where that fails, and macOS's numbered changes heard and checked. The
// real part is tested on a Mac (tests/native/fileIndex.test.ts).
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  type ReadFolder,
  readFolderNatively,
} from '../../src/launcher/fileIndex/crawl';
import {
  EVENTS_LATENCY_MS,
  type FileEvent,
  nativeEvents,
} from '../../src/launcher/fileIndex/watch';
import {
  FILE_INDEX_NATIVE_FILE,
  type FileIndexNative,
  fileIndexNative,
  fileIndexNativePath,
} from '../../src/native/fileIndex';

const FOLDER = '/Users/sam/Documents';

/** The slower way, noting each folder it is asked to read. */
function slowWay() {
  const asked: string[] = [];
  const read: ReadFolder = async (folder) => {
    asked.push(folder);
    return [{ path: path.join(folder, 'slow.txt'), folder: false, mtime: 1 }];
  };
  return { read, asked };
}

describe('reading a folder in bulk', () => {
  test('each thing with whether it is a folder and when it changed, each name once', async () => {
    const slow = slowWay();
    const read = readFolderNatively(
      {
        readFolder: async () => [
          ['Notes.txt', false, 1_700_000_000_123.6],
          ['Photos', true, 1_700_000_000_000],
          ['Notes.txt', false, 1_700_000_000_123.6],
          ['Link to Photos', false, null],
        ],
      },
      slow.read,
    );
    assert.deepEqual(await read(FOLDER), [
      { path: `${FOLDER}/Notes.txt`, folder: false, mtime: 1_700_000_000_124 },
      { path: `${FOLDER}/Photos`, folder: true, mtime: 1_700_000_000_000 },
      { path: `${FOLDER}/Link to Photos`, folder: false, mtime: null },
    ]);
    assert.deepEqual(slow.asked, []);
  });

  test('a name that would lead out of the folder is left out', async () => {
    const read = readFolderNatively({
      readFolder: async () =>
        [
          ['../../etc', false, 1],
          ['a/b', false, 1],
          ['', false, 1],
          ['.', true, 1],
          ['..', true, 1],
          [42, false, 1],
          'not a row',
          ['kept', 'yes', 'never'],
        ] as never,
    });
    assert.deepEqual(await read(FOLDER), [
      { path: `${FOLDER}/kept`, folder: false, mtime: null },
    ]);
  });

  test('a folder gone, or that macOS won’t open, is said so', async () => {
    const slow = slowWay();
    for (const answer of ['gone', 'unreadable'] as const) {
      const read = readFolderNatively(
        { readFolder: async () => answer },
        slow.read,
      );
      assert.equal(await read(FOLDER), answer);
    }
    assert.deepEqual(slow.asked, []);
  });

  test('a bulk read that fails, or throws, is done the slower way', async () => {
    const slow = slowWay();
    const failed = readFolderNatively(
      { readFolder: async () => 'failed' },
      slow.read,
    );
    const threw = readFolderNatively(
      {
        readFolder: async () => {
          throw new Error('no bulk reads on this disk');
        },
      },
      slow.read,
    );
    const refused = readFolderNatively(
      {
        readFolder: () => {
          throw new TypeError('Expected an absolute path.');
        },
      },
      slow.read,
    );
    const odd = readFolderNatively(
      { readFolder: async () => ({ not: 'a list' }) as never },
      slow.read,
    );
    for (const read of [failed, threw, refused, odd]) {
      assert.deepEqual(await read(FOLDER), [
        { path: `${FOLDER}/slow.txt`, folder: false, mtime: 1 },
      ]);
    }
    assert.deepEqual(slow.asked, [FOLDER, FOLDER, FOLDER, FOLDER]);
  });
});

/** A fake of the native part's changes, as FSEvents gives them. */
function fakeNative(overrides: Partial<FileIndexNative> = {}): {
  native: FileIndexNative;
  streams: Map<
    number,
    {
      folders: string[];
      since: number | null;
      latency: number;
      heard: (events: unknown) => void;
    }
  >;
  stopped: number[];
} {
  const streams = new Map();
  const stopped: number[] = [];
  let next = 1;
  const native: FileIndexNative = {
    readFolder: async () => [],
    latestEventId: () => 1234,
    volumeId: () => 'VOL-A',
    watchEvents: (folders, since, latency, heard) => {
      const handle = next++;
      streams.set(handle, { folders, since, latency, heard });
      return handle;
    },
    unwatchEvents: (handle) => {
      stopped.push(handle);
      streams.delete(handle);
    },
    throttleDisk: () => true,
    excludeFromBackup: () => true,
    ...overrides,
  };
  return { native, streams, stopped };
}

describe('hearing of changes', () => {
  test('from the number given, over every folder, each change checked', () => {
    const fake = fakeNative();
    const events = nativeEvents(fake.native);
    const heard: FileEvent[][] = [];
    events.watch(
      ['/Users/sam', '/Volumes/Work'],
      77,
      (list) => heard.push(list),
      () => {
        assert.fail('lost');
      },
    );
    const [stream] = fake.streams.values();
    assert.deepEqual(stream.folders, ['/Users/sam', '/Volumes/Work']);
    assert.equal(stream.since, 77);
    assert.equal(stream.latency, EVENTS_LATENCY_MS);
    stream.heard([
      ['/Users/sam/a.txt', 0x100, 78],
      ['relative/b.txt', 0x100, 79],
      ['/Users/sam/c.txt', 1.5, 80],
      ['/Users/sam/d.txt', 0x200, -1],
      ['/Users/sam/e.txt', 0x200, 2 ** 60],
      ['/Users/sam/f.txt', 0x200, '81'],
      'not a change',
      ['/Users/sam/g.txt', 0x800, 82],
    ]);
    stream.heard('not a list');
    stream.heard([['nothing/good', 0, 1]]);
    assert.deepEqual(heard, [
      [
        { path: '/Users/sam/a.txt', flags: 0x100, id: 78 },
        { path: '/Users/sam/g.txt', flags: 0x800, id: 82 },
      ],
    ]);
  });

  test('from now when no number is given', () => {
    const fake = fakeNative();
    nativeEvents(fake.native).watch(
      ['/Users/sam'],
      null,
      () => {},
      () => {},
    );
    assert.equal([...fake.streams.values()][0].since, null);
  });

  test('stopped once, and nothing heard after', () => {
    const fake = fakeNative();
    const heard: FileEvent[][] = [];
    const stop = nativeEvents(fake.native).watch(
      ['/Users/sam'],
      null,
      (list) => heard.push(list),
      () => {},
    );
    const [[handle, stream]] = fake.streams.entries();
    stop();
    stop();
    assert.deepEqual(fake.stopped, [handle]);
    stream.heard([['/Users/sam/late.txt', 0x100, 5]]);
    assert.deepEqual(heard, []);
  });

  test('a stream that couldn’t start, or threw, is lost at once', () => {
    for (const watchEvents of [
      () => null,
      () => {
        throw new TypeError('Expected the folders to watch.');
      },
    ]) {
      const fake = fakeNative({ watchEvents });
      let lost = 0;
      const stop = nativeEvents(fake.native).watch(
        ['/Users/sam'],
        null,
        () => {},
        () => {
          lost += 1;
        },
      );
      assert.equal(lost, 1);
      stop();
      assert.deepEqual(fake.stopped, []);
    }
  });

  test('a change the index throws on is reported, and the stream goes on', () => {
    const fake = fakeNative();
    let calls = 0;
    nativeEvents(fake.native).watch(
      ['/Users/sam'],
      null,
      () => {
        calls += 1;
        throw new Error('boom');
      },
      () => {},
    );
    const [stream] = fake.streams.values();
    const warn = console.error;
    console.error = () => {};
    try {
      stream.heard([['/Users/sam/a', 0, 1]]);
      stream.heard([['/Users/sam/b', 0, 2]]);
    } finally {
      console.error = warn;
    }
    assert.equal(calls, 2);
  });

  test('the latest number and a volume, or null where they can’t be told', () => {
    assert.equal(nativeEvents(fakeNative().native).latestId(), 1234);
    assert.equal(
      nativeEvents(fakeNative().native).volume('/Users/sam'),
      'VOL-A',
    );
    for (const latestEventId of [
      () => -1,
      () => 2 ** 60,
      () => Number.NaN,
      () => {
        throw new Error('no');
      },
    ]) {
      assert.equal(
        nativeEvents(fakeNative({ latestEventId }).native).latestId(),
        null,
      );
    }
    for (const volumeId of [
      () => null,
      () => '',
      () => 5 as never,
      () => {
        throw new Error('no');
      },
    ]) {
      assert.equal(
        nativeEvents(fakeNative({ volumeId }).native).volume('/x'),
        null,
      );
    }
  });
});

describe('where the native part is', () => {
  test('in native/ beside the built core, else beside its source', () => {
    assert.equal(
      fileIndexNativePath('/app/dist', () => true),
      path.join('/app/dist', 'native', FILE_INDEX_NATIVE_FILE),
    );
    assert.equal(
      fileIndexNativePath('/src/native', () => false),
      path.join('/src/native', FILE_INDEX_NATIVE_FILE),
    );
  });

  test(
    'none off a Mac: folders are read and watched as Node does',
    {
      skip: process.platform === 'darwin' && 'this is a Mac',
    },
    () => {
      assert.equal(fileIndexNative('/nowhere/file_index.node'), null);
    },
  );
});
