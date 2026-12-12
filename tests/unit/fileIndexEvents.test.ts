// SPDX-License-Identifier: GPL-3.0-or-later
// The file index carrying on from macOS's numbered changes (FSEvents), with
// a fake of them, real temporary folders and a fake clock: what changed
// while it was stopped is heard first and then each change as it comes, so
// that nothing is looked through as it starts; a volume that changed, or
// changes lost, mean a look; and the number it has got to is saved only
// once what it covers is written.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  EVENT,
  LOOK_EVERY_MS,
  readEventsMark,
} from '../../shared/launcher/fileEvents';
import { readLookState } from '../../shared/launcher/fileIndex';
import {
  type ReadFolder,
  readFolderFromDisk,
} from '../../src/launcher/fileIndex/crawl';
import {
  FileIndexer,
  type FileIndexerDeps,
  LOST_LOOK_MS,
  SETTLE_MS,
} from '../../src/launcher/fileIndex/indexer';
import { INDEX_FILE, META } from '../../src/launcher/fileIndex/layout';
import type { FileEvent, FileEvents } from '../../src/launcher/fileIndex/watch';
import type { IndexEntry } from '../../src/launcher/fileIndex/writer';
import type { Clock } from '../../src/launcher/scheduler';

const GB = 1024 ** 3;
const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A new empty folder, by its real path: on macOS the temporary folder is
 *  reached through a link. */
function newDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'olx-events-')));
  made.push(dir);
  return dir;
}

/** Writes each file (a path ending in "/" is a folder) under `root`. */
function tree(root: string, files: string[]): void {
  for (const one of files) {
    const full = path.join(root, one);
    if (one.endsWith('/')) mkdirSync(full, { recursive: true });
    else {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, one);
    }
  }
}

/** A clock whose waits run only when the test moves it on. */
function fakeClock(start = 100 * LOOK_EVERY_MS) {
  let now = start;
  let waits: { at: number; run: () => void }[] = [];
  const clock: Clock & { advance(ms: number): void; set(at: number): void } = {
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
    set(at) {
      now = at;
    },
  };
  return clock;
}

/** macOS's numbered changes, as the test tells them. */
function fakeEvents() {
  let latest = 1000;
  let volume: string | null = 'VOL-A';
  const streams: {
    folders: string[];
    since: number | null;
    heard: (events: FileEvent[]) => void;
    lost: () => void;
    on: boolean;
  }[] = [];
  let refuse = false;
  const events: FileEvents = {
    latestId: () => latest,
    volume: () => volume,
    watch(folders, since, heard, lost) {
      const stream = { folders: [...folders], since, heard, lost, on: true };
      streams.push(stream);
      if (refuse) {
        stream.on = false;
        lost();
      }
      return () => {
        stream.on = false;
      };
    },
  };
  return {
    events,
    streams,
    /** The stream running now. */
    running() {
      const on = streams.filter((one) => one.on);
      assert.equal(on.length, 1, 'one stream runs');
      return on[0];
    },
    /** Tells the running stream of changes, each numbered after the last;
     *  the number of the last. */
    tell(...changes: (string | [string, number])[]) {
      const list = changes.map((one) => {
        const [filePath, flags] = typeof one === 'string' ? [one, 0x100] : one;
        latest += 1;
        return { path: filePath, flags, id: latest };
      });
      this.running().heard(list);
      return latest;
    },
    /** Changes made while nothing listened. */
    happen(count = 1) {
      latest += count;
      return latest;
    },
    setVolume(next: string | null) {
      volume = next;
    },
    setLatest(next: number) {
      latest = next;
    },
    refuse() {
      refuse = true;
    },
  };
}

/** An indexer of `home` in `dir`, noting each folder read. */
function indexer(
  home: string,
  dir: string,
  fake: ReturnType<typeof fakeEvents>,
  extra: Partial<FileIndexerDeps> = {},
) {
  const clock = fakeClock();
  const reads: string[] = [];
  const read: ReadFolder = (folder) => {
    reads.push(folder);
    return readFolderFromDisk(folder);
  };
  const index = new FileIndexer({
    dir,
    home,
    folders: () => [],
    keeps: async () => () => true,
    read,
    events: fake.events,
    watch: () => {
      throw new Error('Node’s watch is never used beside macOS’s changes');
    },
    clock,
    freeSpace: async () => 100 * GB,
    breathe: async () => {},
    ...extra,
  });
  return { index, clock, reads };
}

/** A value from the index's `meta`, read on a connection of its own. */
function meta(dir: string, key: string): string | null {
  const sql = new DatabaseSync(path.join(dir, INDEX_FILE), { readOnly: true });
  try {
    const row = sql.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  } finally {
    sql.close();
  }
}

/** Every path listed, relative to `home`, sorted. */
function listed(dir: string, home: string): string[] {
  const sql = new DatabaseSync(path.join(dir, INDEX_FILE), { readOnly: true });
  try {
    return (
      sql
        .prepare(
          "SELECT f.path || '/' || e.name AS p FROM entry e JOIN folder f ON f.id = e.parent",
        )
        .all() as { p: string }[]
    )
      .map((row) => path.relative(home, row.p))
      .sort();
  } finally {
    sql.close();
  }
}

const markOf = (dir: string) => readEventsMark(meta(dir, META.events));

/** Waits `ms` of real time. */
const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A home looked through once, by a first index that was then stopped. */
async function lookedThrough(files: string[]) {
  const home = path.join(newDir(), 'home');
  tree(home, files);
  const dir = path.join(newDir(), 'launcher');
  const fake = fakeEvents();
  const first = indexer(home, dir, fake);
  await first.index.start();
  await first.index.idle();
  await first.index.stop();
  return { home, dir, fake, first };
}

describe('the first look', () => {
  test('looks through everything, hearing changes from its start, saved with the volume', async () => {
    const { home, dir, fake, first } = await lookedThrough([
      'Notes.txt',
      'Work/Plan.txt',
    ]);
    assert.ok(first.reads.includes(home));
    assert.deepEqual(fake.streams[0].folders, [home]);
    assert.equal(fake.streams[0].since, 1000);
    assert.deepEqual(markOf(dir), { id: 1000, volumes: { [home]: 'VOL-A' } });
    assert.equal(meta(dir, META.look), null);
    assert.ok(meta(dir, META.looked) !== null);
    assert.deepEqual(listed(dir, home), ['Notes.txt', 'Work', 'Work/Plan.txt']);
  });

  test('its files are kept out of Time Machine', async () => {
    const home = path.join(newDir(), 'home');
    tree(home, ['a.txt']);
    const dir = path.join(newDir(), 'launcher');
    const kept: string[] = [];
    const { index } = indexer(home, dir, fakeEvents(), {
      keepOutOfBackup: (file) => void kept.push(path.basename(file)),
    });
    await index.start();
    await index.idle();
    await index.stop();
    assert.ok(kept.includes(INDEX_FILE));
    assert.ok(kept.every((name) => name.startsWith(INDEX_FILE)));
  });

  test('one that throws keeps nothing from starting', async () => {
    const home = path.join(newDir(), 'home');
    tree(home, ['a.txt']);
    const dir = path.join(newDir(), 'launcher');
    const warn = console.warn;
    console.warn = () => {};
    try {
      const { index } = indexer(home, dir, fakeEvents(), {
        keepOutOfBackup: () => {
          throw new Error('no');
        },
      });
      assert.equal(await index.start(), true);
      await index.idle();
      await index.stop();
      assert.deepEqual(listed(dir, home), ['a.txt']);
    } finally {
      console.warn = warn;
    }
  });
});

describe('starting again', () => {
  test('looks through nothing: what changed meanwhile is heard first, then each change', async () => {
    const { home, dir, fake } = await lookedThrough([
      'Notes.txt',
      'Old.txt',
      'Work/Plan.txt',
    ]);
    // Changed while the index was stopped.
    tree(home, ['New.txt']);
    rmSync(path.join(home, 'Old.txt'));
    fake.happen(5);

    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    assert.equal(again.reads.length, 0);
    const stream = fake.running();
    assert.equal(stream.since, 1000);
    // FSEvents replays what it kept, then says it has.
    fake.tell(path.join(home, 'New.txt'), path.join(home, 'Old.txt'), [
      '/',
      EVENT.historyDone,
    ]);
    again.clock.advance(SETTLE_MS);
    await again.index.idle();
    assert.deepEqual(listed(dir, home), [
      'New.txt',
      'Notes.txt',
      'Work',
      'Work/Plan.txt',
    ]);
    // And then as they come.
    tree(home, ['Work/Budget.txt']);
    const last = fake.tell(path.join(home, 'Work/Budget.txt'));
    again.clock.advance(SETTLE_MS);
    await again.index.idle();
    assert.ok(listed(dir, home).includes('Work/Budget.txt'));
    assert.equal(markOf(dir)?.id, last);
    assert.equal(again.reads.length, 0);
    await again.index.stop();
  });

  test('its size is said once measured, with nothing else to say', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    const reports: { state: string; bytes: number }[] = [];
    let sizeSaid: () => void = () => {};
    const sizeLanded = new Promise<void>((resolve) => {
      sizeSaid = resolve;
    });
    const again = indexer(home, dir, fake, {
      report: ({ state, bytes }) => {
        reports.push({ state, bytes });
        if (bytes > 0) sizeSaid();
      },
    });
    await again.index.start();
    await again.index.idle();
    // Measured off the start's path, it lands a moment later: the whole
    // suite runs at once, so that moment is given room.
    let guard: NodeJS.Timeout | undefined;
    const waited = await Promise.race([
      sizeLanded.then(() => true),
      new Promise<false>((resolve) => {
        guard = setTimeout(() => resolve(false), 10_000);
      }),
    ]);
    clearTimeout(guard);
    assert.ok(waited, 'the size was never said');
    // Carried on from macOS's changes: no look, which would say it too.
    assert.equal(again.reads.length, 0);
    // Started with no size yet, then said again, with it, unprompted.
    assert.equal(reports[0].bytes, 0);
    const sized = reports.find(({ bytes }) => bytes > 0);
    assert.equal(sized?.state, 'ready');
    // Said once: nothing more while nothing changes.
    const said = reports.length;
    await delay(200);
    assert.equal(reports.length, said);
    await again.index.stop();
  });

  test('stopped before its size lands, nothing more is said', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    const reports: { state: string; bytes: number }[] = [];
    const again = indexer(home, dir, fake, {
      report: ({ state, bytes }) => void reports.push({ state, bytes }),
    });
    await again.index.start();
    await again.index.stop();
    const said = reports.length;
    await delay(500);
    assert.equal(reports.length, said);
    assert.equal(reports.at(-1)?.state, 'off');
    assert.equal(again.index.progress().bytes, 0);
  });

  test('the number is saved only once what it covers is written', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const again = indexer(home, dir, fake, {
      stat: async (filePath) => {
        await held;
        return { path: filePath, folder: false, mtime: 5 } as IndexEntry;
      },
    });
    await again.index.start();
    await again.index.idle();
    tree(home, ['Later.txt']);
    fake.tell(path.join(home, 'Later.txt'));
    again.clock.advance(SETTLE_MS);
    // Heard, being looked at, not yet written.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(markOf(dir)?.id, 1000);
    release();
    await again.index.idle();
    assert.equal(markOf(dir)?.id, 1001);
    await again.index.stop();
  });

  test('stopped while it looks at a change, the number stays, and the change is heard again', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const again = indexer(home, dir, fake, {
      stat: async (filePath) => {
        await held;
        return { path: filePath, folder: false, mtime: 5 } as IndexEntry;
      },
    });
    await again.index.start();
    await again.index.idle();
    fake.tell(path.join(home, 'Later.txt'));
    again.clock.advance(SETTLE_MS);
    await new Promise((resolve) => setImmediate(resolve));
    const stopping = again.index.stop();
    release();
    await stopping;
    assert.equal(markOf(dir)?.id, 1000);

    const third = indexer(home, dir, fake);
    await third.index.start();
    assert.equal(fake.running().since, 1000);
    await third.index.stop();
  });

  test('a change outside what is listed is passed over, and the number kept for later', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    const again = indexer(home, dir, fake);
    await again.index.start();
    fake.tell(path.join(home, 'Library/Caches/x.db'), '/private/var/x');
    again.clock.advance(SETTLE_MS);
    await again.index.idle();
    assert.deepEqual(listed(dir, home), ['Notes.txt']);
    // Heard again next time, which costs nothing.
    assert.equal(markOf(dir)?.id, 1000);
    await again.index.stop();
  });

  test('a volume that changed, as on another Mac, means a look afresh', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    fake.setVolume('VOL-B');
    fake.happen(10);
    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    assert.ok(again.reads.includes(home));
    assert.equal(fake.running().since, 1010);
    assert.deepEqual(markOf(dir), { id: 1010, volumes: { [home]: 'VOL-B' } });
    await again.index.stop();
  });

  test('a volume that can’t be told means a look, and no mark is kept that would skip one', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    fake.setVolume(null);
    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    assert.ok(again.reads.includes(home));
    await again.index.stop();
    fake.setVolume('VOL-A');
    const third = indexer(home, dir, fake);
    await third.index.start();
    await third.index.idle();
    assert.ok(third.reads.includes(home));
    await third.index.stop();
  });

  test('numbers that started again from fewer mean a look afresh', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    fake.setLatest(10);
    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    assert.ok(again.reads.includes(home));
    assert.equal(markOf(dir)?.id, 10);
    await again.index.stop();
  });

  test('a mark that isn’t whole means a look afresh', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    const sql = new DatabaseSync(path.join(dir, INDEX_FILE));
    sql
      .prepare('UPDATE meta SET value = ? WHERE key = ?')
      .run('{"id":"lots"}', META.events);
    sql.close();
    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    assert.ok(again.reads.includes(home));
    await again.index.stop();
  });

  test('a stream that won’t start means a look later, which watches again', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    fake.refuse();
    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    assert.equal(again.reads.length, 0);
    again.clock.advance(LOST_LOOK_MS - 1);
    await again.index.idle();
    assert.equal(again.reads.length, 0);
    again.clock.advance(1);
    await again.index.idle();
    assert.ok(again.reads.includes(home));
    await again.index.stop();
  });
});

describe('what macOS says couldn’t be followed', () => {
  test('too much changed in a folder: that folder alone is looked through, and what went is forgotten', async () => {
    const { home, dir, fake } = await lookedThrough([
      'Notes.txt',
      'Work/Plan.txt',
      'Work/Old/Draft.txt',
      'Play/Game.txt',
    ]);
    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    rmSync(path.join(home, 'Work/Old'), { recursive: true });
    tree(home, ['Work/Fresh/Idea.txt', 'Play/Unheard.txt']);
    fake.tell([path.join(home, 'Work'), EVENT.mustScanSubDirs]);
    again.clock.advance(SETTLE_MS);
    await again.index.idle();
    assert.deepEqual(again.reads.sort(), [
      path.join(home, 'Work'),
      path.join(home, 'Work/Fresh'),
    ]);
    assert.deepEqual(listed(dir, home), [
      'Notes.txt',
      'Play',
      'Play/Game.txt',
      'Work',
      'Work/Fresh',
      'Work/Fresh/Idea.txt',
      'Work/Plan.txt',
    ]);
    assert.equal(markOf(dir)?.id, 1001);
    await again.index.stop();
  });

  test('a folder to look through that is gone is forgotten, all in it', async () => {
    const { home, dir, fake } = await lookedThrough([
      'Work/Plan.txt',
      'Notes.txt',
    ]);
    const again = indexer(home, dir, fake);
    await again.index.start();
    rmSync(path.join(home, 'Work'), { recursive: true });
    fake.tell([path.join(home, 'Work'), EVENT.mustScanSubDirs]);
    again.clock.advance(SETTLE_MS);
    await again.index.idle();
    assert.deepEqual(listed(dir, home), ['Notes.txt']);
    await again.index.stop();
  });

  test('a folder that holds the home folder: the home folder is looked through', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    const again = indexer(home, dir, fake);
    await again.index.start();
    tree(home, ['Unheard.txt']);
    fake.tell([path.dirname(home), EVENT.mustScanSubDirs]);
    again.clock.advance(SETTLE_MS);
    await again.index.idle();
    assert.ok(again.reads.includes(home));
    assert.ok(listed(dir, home).includes('Unheard.txt'));
    await again.index.stop();
  });

  for (const [name, flags] of [
    [
      'changes dropped by Offlane’s side',
      EVENT.userDropped | EVENT.mustScanSubDirs,
    ],
    [
      'changes dropped by the system',
      EVENT.kernelDropped | EVENT.mustScanSubDirs,
    ],
    ['numbers started again', EVENT.idsWrapped],
    ['the home folder moved', EVENT.rootChanged],
  ] as const) {
    test(`${name}: everything is looked through, hearing from its start`, async () => {
      const { home, dir, fake } = await lookedThrough(['Notes.txt']);
      const again = indexer(home, dir, fake);
      await again.index.start();
      tree(home, ['Unheard.txt']);
      const id = fake.tell([home, flags]);
      again.clock.advance(SETTLE_MS);
      await again.index.idle();
      assert.ok(again.reads.includes(home));
      assert.ok(listed(dir, home).includes('Unheard.txt'));
      assert.equal(fake.running().since, id);
      assert.equal(markOf(dir)?.id, id);
      await again.index.stop();
    });
  }

  test('a volume mounted or unmounted forgets nothing', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    const again = indexer(home, dir, fake);
    await again.index.start();
    fake.tell([path.join(home, 'Disk'), EVENT.unmount], [home, EVENT.mount]);
    again.clock.advance(SETTLE_MS);
    await again.index.idle();
    assert.equal(again.reads.length, 0);
    assert.deepEqual(listed(dir, home), ['Notes.txt']);
    await again.index.stop();
  });
});

describe('a look stopped part way', () => {
  test('carries on from its folders, hearing what changed since it began', async () => {
    const home = path.join(newDir(), 'home');
    // Enough for a batch to be written before it stops.
    const files = Array.from(
      { length: 3000 },
      (_, at) => `d${at % 5}/f${at}.txt`,
    );
    tree(home, files);
    const dir = path.join(newDir(), 'launcher');
    const fake = fakeEvents();
    // Stopped after the third folder inside the home folder is read.
    let first: ReturnType<typeof indexer>;
    let stopping: Promise<void> | null = null;
    first = indexer(home, dir, fake, {
      read: async (folder) => {
        first.reads.push(folder);
        if (first.reads.length === 4) stopping ??= first.index.stop();
        return readFolderFromDisk(folder);
      },
    });
    await first.index.start();
    await first.index.idle();
    await stopping;
    const saved = readLookState(meta(dir, META.look));
    assert.ok(saved, 'where the look was is saved');
    assert.equal(markOf(dir)?.id, 1000);
    // Changes go on while it is stopped.
    fake.happen(7);

    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    assert.equal(fake.streams.at(-1)?.since, 1000);
    assert.ok(!again.reads.includes(home), 'the home folder isn’t read again');
    assert.deepEqual(
      listed(dir, home),
      [...new Set([...files, ...files.map((one) => path.dirname(one))])].sort(),
    );
    assert.equal(meta(dir, META.look), null);
    // The mark stays where the look began until a change is written.
    assert.equal(markOf(dir)?.id, 1000);
    await again.index.stop();
  });

  test('on another volume now, it starts afresh', async () => {
    const home = path.join(newDir(), 'home');
    tree(
      home,
      Array.from({ length: 10 }, (_, at) => `d${at}/f.txt`),
    );
    const dir = path.join(newDir(), 'launcher');
    const fake = fakeEvents();
    let first: ReturnType<typeof indexer>;
    let stopping: Promise<void> | null = null;
    first = indexer(home, dir, fake, {
      read: async (folder) => {
        first.reads.push(folder);
        if (first.reads.length === 3) stopping ??= first.index.stop();
        return readFolderFromDisk(folder);
      },
    });
    await first.index.start();
    await first.index.idle();
    await stopping;
    assert.ok(readLookState(meta(dir, META.look)));
    fake.setVolume('VOL-B');
    fake.happen(3);
    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    assert.ok(again.reads.includes(home));
    assert.equal(fake.streams.at(-1)?.since, 1003);
    await again.index.stop();
  });
});

describe('the weekly look', () => {
  test('comes a week after the last, counted across starts', async () => {
    const { home, dir, fake, first } = await lookedThrough(['Notes.txt']);
    const again = indexer(home, dir, fake);
    // Six days after the first look ended.
    again.clock.set(first.clock.now() + LOOK_EVERY_MS - 24 * 3_600_000);
    await again.index.start();
    await again.index.idle();
    assert.equal(again.reads.length, 0);
    again.clock.advance(24 * 3_600_000 - 1);
    await again.index.idle();
    assert.equal(again.reads.length, 0);
    again.clock.advance(1);
    await again.index.idle();
    assert.ok(again.reads.includes(home));
    await again.index.stop();
  });

  test('a start more than a week after the last look looks at once', async () => {
    const { home, dir, fake, first } = await lookedThrough(['Notes.txt']);
    const again = indexer(home, dir, fake);
    again.clock.set(first.clock.now() + LOOK_EVERY_MS);
    await again.index.start();
    await again.index.idle();
    assert.ok(again.reads.includes(home));
    await again.index.stop();
  });

  test('then a week after that one', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    const again = indexer(home, dir, fake);
    again.clock.set(again.clock.now() + 2 * LOOK_EVERY_MS);
    await again.index.start();
    await again.index.idle();
    const after = again.reads.length;
    again.clock.advance(LOOK_EVERY_MS - 1);
    await again.index.idle();
    assert.equal(again.reads.length, after);
    again.clock.advance(1);
    await again.index.idle();
    assert.ok(again.reads.length > after);
    await again.index.stop();
  });
});

describe('deleting the index', () => {
  test('stops hearing changes, and leaves no mark behind', async () => {
    const { home, dir, fake } = await lookedThrough(['Notes.txt']);
    const again = indexer(home, dir, fake);
    await again.index.start();
    await again.index.idle();
    const stream = fake.running();
    await again.index.erase();
    assert.equal(stream.on, false);
    const fresh = indexer(home, dir, fake);
    await fresh.index.start();
    await fresh.index.idle();
    // Made afresh, from a look.
    assert.ok(fresh.reads.includes(home));
    await fresh.index.stop();
  });
});
