// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { FileSearchOptions } from '../../src/launcher/providers/files';
import { searchFiles } from '../../src/launcher/providers/files';
import {
  IgnoreFile,
  type KeepsFile,
} from '../../src/launcher/providers/ignore';
import type { Clock } from '../../src/launcher/scheduler';
import { crawl } from '../../src/launcher/fileIndex/crawl';
import {
  DISK_EVERY_MS,
  FileIndexer,
  type FileIndexerDeps,
  LOOK_EVERY_MS,
  SETTLE_MS,
} from '../../src/launcher/fileIndex/indexer';
import {
  INDEX_FILE,
  type IndexEntry,
  openFileIndex,
} from '../../src/launcher/fileIndex/store';
import type { WatchTree } from '../../src/launcher/fileIndex/watch';

const GB = 1024 ** 3;
const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A new empty folder, by its real path: on macOS the temporary folder is
 *  reached through a link. */
function newDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'olx-index-')));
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
function fakeClock(start = 1_000_000): Clock & { advance(ms: number): void } {
  let now = start;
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

/** A watch the test tells of changes, as FSEvents would. */
function fakeWatch() {
  const watching = new Map<
    string,
    { changed: (filePath: string | null) => void; lost: () => void }
  >();
  const watch: WatchTree = (folder, changed, lost) => {
    watching.set(folder, { changed, lost });
    return () => {
      if (watching.get(folder)?.changed === changed) watching.delete(folder);
    };
  };
  return {
    watch,
    watching,
    /** Replays what FSEvents said, in order. */
    replay(...paths: (string | null)[]) {
      for (const one of paths) {
        const root = [...watching.keys()].find(
          (folder) => one === null || one.startsWith(`${folder}/`),
        );
        if (root) watching.get(root)?.changed(one);
      }
    },
  };
}

const keepAll: KeepsFile = () => true;
const noBreath = async () => {};

/** An indexer of `home`, keeping its database in a folder of its own. */
function indexer(
  home: string,
  extra: Partial<FileIndexerDeps> = {},
): {
  index: FileIndexer;
  dir: string;
  clock: ReturnType<typeof fakeClock>;
  watch: ReturnType<typeof fakeWatch>;
  folders: string[];
} {
  const dir = path.join(newDir(), 'launcher');
  const clock = fakeClock();
  const watch = fakeWatch();
  const folders: string[] = [];
  const index = new FileIndexer({
    dir,
    home,
    folders: () => folders,
    keeps: async () => keepAll,
    watch: watch.watch,
    clock,
    freeSpace: async () => 100 * GB,
    breathe: noBreath,
    ...extra,
  });
  return { index, dir, clock, watch, folders };
}

/** The paths found for `text`, sorted, from `home`. */
const found = (index: FileIndexer, text: string, home: string) =>
  index
    .search(text, null)
    .map((one) => path.relative(home, one.path))
    .sort();

/** The fixture tree most tests look through. */
const FIXTURE = [
  'Documents/Tax Return 2024.pdf',
  'Documents/Work/Quarterly Report.key/Index.zip',
  'Documents/Work/notes.txt',
  'Projects/site/index.html',
  'Projects/site/node_modules/left-pad/index.js',
  'Projects/site/.git/HEAD',
  'Library/Caches/com.example/cache.db',
  'Library/Application Support/Example/settings.json',
  'Library/Containers/com.example/Data/Library/Caches/thumbs.db',
  'Pictures/Holiday.photoslibrary/database/Photos.sqlite',
  '.config/tool/settings.json',
  '.zshrc',
  '.Trash/old report.txt',
];

describe('the file index’s database', () => {
  test('a part of a name finds it, whatever its case or accents', async () => {
    const db = await openFileIndex(newDir());
    db.put(
      [
        {
          path: '/Users/me/Documents/Résumé Final.pdf',
          folder: false,
          mtime: 1,
        },
        { path: '/Users/me/Documents/notes.txt', folder: false, mtime: 2 },
        // As macOS may hand a name over: decomposed.
        { path: '/Users/me/Music/Café Songs', folder: true, mtime: 3 },
      ],
      1,
    );
    const names = (text: string) =>
      db.search(text, null).map((one) => path.basename(one.path));
    assert.deepEqual(names('resume'), ['Résumé Final.pdf']);
    assert.deepEqual(names('SUMÉ fin'), ['Résumé Final.pdf']);
    assert.deepEqual(names('café'), ['Café Songs']);
    assert.deepEqual(names('nothing'), []);
    // A word of the folders above finds what is inside, after a name.
    assert.deepEqual(names('documents notes'), ['notes.txt']);
    assert.deepEqual(names('music'), ['Café Songs']);
    db.close();
  });

  test('a search looks only inside the folder asked', async () => {
    const db = await openFileIndex(newDir());
    db.put(
      [
        { path: '/Users/me/Documents/plan.txt', folder: false, mtime: 1 },
        { path: '/Users/me/Documents2/plan.txt', folder: false, mtime: 1 },
        { path: '/Volumes/Archive/plan.txt', folder: false, mtime: 1 },
      ],
      1,
    );
    assert.deepEqual(
      db.search('plan', '/Users/me/Documents').map((one) => one.path),
      ['/Users/me/Documents/plan.txt'],
    );
    assert.equal(db.search('plan', null).length, 3);
    db.close();
  });

  test('a folder forgotten takes all inside it, and nothing beside it', async () => {
    const db = await openFileIndex(newDir());
    const entries: IndexEntry[] = [
      { path: '/a/b', folder: true, mtime: 1 },
      { path: '/a/b/one.txt', folder: false, mtime: 1 },
      { path: '/a/b/c/two.txt', folder: false, mtime: 1 },
      { path: '/a/bb/three.txt', folder: false, mtime: 1 },
      { path: '/a/b.txt', folder: false, mtime: 1 },
    ];
    db.put(entries, 1);
    db.removeInside('/a/b');
    assert.ok(db.get('/a/b'));
    assert.equal(db.count(), 3);
    db.removeTree('/a/b');
    assert.equal(db.get('/a/b'), null);
    assert.deepEqual(
      db.search('three', null).map((one) => one.path),
      ['/a/bb/three.txt'],
    );
    assert.equal(db.count(), 2);
    // Nothing gone is found by its name.
    assert.deepEqual(db.search('one.txt', null), []);
    db.close();
  });

  test('what a look didn’t see is swept away, but not what it couldn’t read', async () => {
    const db = await openFileIndex(newDir());
    db.put(
      [
        { path: '/r/kept.txt', folder: false, mtime: 1 },
        { path: '/r/gone.txt', folder: false, mtime: 1 },
        { path: '/r/locked', folder: true, mtime: 1 },
        { path: '/r/locked/inside.txt', folder: false, mtime: 1 },
        { path: '/other/elsewhere.txt', folder: false, mtime: 1 },
      ],
      1,
    );
    db.put([{ path: '/r/kept.txt', folder: false, mtime: 2 }], 2);
    db.put([{ path: '/r/locked', folder: true, mtime: 1 }], 2);
    db.keepTree('/r/locked', 2);
    assert.equal(db.sweep('/r', 2), 1);
    assert.equal(db.get('/r/gone.txt'), null);
    assert.ok(db.get('/r/locked/inside.txt'));
    assert.ok(db.get('/other/elsewhere.txt'));
    assert.equal(db.get('/r/kept.txt')?.mtime, 2);
    // A folder taken off the list goes whole.
    db.keepOnly(['/r']);
    assert.equal(db.get('/other/elsewhere.txt'), null);
    assert.equal(db.count(), 3);
    db.close();
  });

  test('a file that isn’t the index’s own is made afresh', async () => {
    const dir = newDir();
    writeFileSync(path.join(dir, INDEX_FILE), 'not a database');
    const db = await openFileIndex(dir);
    assert.equal(db.count(), 0);
    db.close();
  });
});

describe('looking through a folder', () => {
  test('lists the person’s files, and never what a program keeps for itself', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    symlinkSync(path.join(home, 'Documents'), path.join(home, 'Linked'));
    const seen: IndexEntry[] = [];
    const ended = await crawl(home, {
      keeps: keepAll,
      put: (entries) => void seen.push(...entries),
      unreadable: () => {},
      stopped: () => false,
      breathe: noBreath,
    });
    assert.equal(ended, 'done');
    const paths = seen.map((one) => path.relative(home, one.path)).sort();
    assert.deepEqual(paths, [
      '.config',
      '.zshrc',
      'Documents',
      'Documents/Tax Return 2024.pdf',
      'Documents/Work',
      'Documents/Work/Quarterly Report.key',
      'Documents/Work/notes.txt',
      'Library',
      'Library/Application Support',
      'Library/Application Support/Example',
      'Library/Application Support/Example/settings.json',
      'Library/Containers',
      'Library/Containers/com.example',
      'Library/Containers/com.example/Data',
      'Library/Containers/com.example/Data/Library',
      // A link is listed, never followed.
      'Linked',
      'Pictures',
      'Pictures/Holiday.photoslibrary',
      'Projects',
      'Projects/site',
      'Projects/site/index.html',
    ]);
    const linked = seen.find((one) => one.path.endsWith('/Linked'));
    assert.equal(linked?.folder, false);
    assert.ok(seen.every((one) => typeof one.mtime === 'number'));
  });

  test('what the ignore file names is left out, with all inside it', async () => {
    const home = newDir();
    tree(home, [...FIXTURE, '.offlaneignore']);
    writeFileSync(path.join(home, '.offlaneignore'), 'Work/\n*.pdf\n');
    const keeps = await new IgnoreFile(home).keeps();
    const seen: string[] = [];
    await crawl(home, {
      keeps,
      put: (entries) => void seen.push(...entries.map((one) => one.path)),
      unreadable: () => {},
      stopped: () => false,
      breathe: noBreath,
    });
    assert.ok(!seen.some((one) => one.includes('/Work')));
    assert.ok(!seen.some((one) => one.endsWith('.pdf')));
    assert.ok(seen.includes(path.join(home, 'Projects/site/index.html')));
  });

  test('a folder it can’t read is told of; stopping stops it', async () => {
    const unreadable: string[] = [];
    let reads = 0;
    const ended = await crawl('/r', {
      read: async (folder) => {
        reads += 1;
        if (folder === '/r/locked') return 'unreadable';
        if (folder === '/r') {
          return [
            { path: '/r/locked', folder: true, mtime: 1 },
            { path: '/r/open', folder: true, mtime: 1 },
          ];
        }
        return [];
      },
      keeps: keepAll,
      put: () => {},
      unreadable: (folder) => void unreadable.push(folder),
      stopped: () => false,
      breathe: noBreath,
    });
    assert.equal(ended, 'done');
    assert.deepEqual(unreadable, ['/r/locked']);
    assert.equal(reads, 3);
    assert.equal(
      await crawl('/r', {
        read: async () => [],
        keeps: keepAll,
        put: () => {},
        unreadable: () => {},
        stopped: () => true,
      }),
      'stopped',
    );
  });
});

describe('the file index', () => {
  test('off until started, and its database made only then', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    const { index, dir } = indexer(home);
    assert.equal(index.status().state, 'off');
    assert.deepEqual(index.search('report', null), []);
    assert.ok(await index.start());
    await index.idle();
    const status = index.status();
    assert.equal(status.state, 'ready');
    assert.equal(status.files, 20);
    assert.ok(status.bytes > 0);
    assert.deepEqual(status.folders, [home]);
    assert.ok(readdirSync(dir).includes(INDEX_FILE));
    assert.deepEqual(found(index, 'tax', home), [
      'Documents/Tax Return 2024.pdf',
    ]);
    // A package is found as one file; nothing in it is.
    assert.deepEqual(found(index, 'quarterly', home), [
      'Documents/Work/Quarterly Report.key',
    ]);
    assert.deepEqual(found(index, 'left-pad', home), []);
    assert.deepEqual(found(index, 'thumbs', home), []);
    await index.stop();
  });

  test('turned off, what it listed is kept for when it is on again', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    const { index, dir } = indexer(home);
    await index.start();
    await index.idle();
    await index.stop();
    assert.equal(index.status().state, 'off');
    assert.deepEqual(index.search('tax', null), []);
    assert.ok(readdirSync(dir).includes(INDEX_FILE));
    await index.start();
    assert.equal(index.status().files, 20);
    await index.idle();
    await index.stop();
  });

  test('cleared, nothing of it is left on disk', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    const { index, dir, watch } = indexer(home);
    await index.start();
    await index.idle();
    await index.clear();
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.startsWith(INDEX_FILE)),
      [],
    );
    assert.equal(watch.watching.size, 0);
    assert.deepEqual(index.status(), {
      state: 'off',
      files: 0,
      bytes: 0,
      unreadable: 0,
      folders: [home],
    });
  });

  test('turned off while it opens, it never starts', async () => {
    const home = newDir();
    const { index, watch } = indexer(home);
    const starting = index.start();
    await index.stop();
    assert.equal(await starting, false);
    assert.equal(index.isOn(), false);
    assert.equal(watch.watching.size, 0);
  });

  test('changes heard of are looked at, and only those', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    let reads = 0;
    const { index, clock, watch } = indexer(home, {
      read: async (folder) => {
        reads += 1;
        const { readFolderFromDisk } =
          await import('../../src/launcher/fileIndex/crawl');
        return readFolderFromDisk(folder);
      },
    });
    await index.start();
    await index.idle();
    const before = reads;

    // A file made, a folder moved in with what is in it, one renamed, and
    // a folder deleted: as FSEvents tells of them.
    tree(home, ['Documents/Invoice 7.pdf', 'Inbox/Scans/scan-001.png']);
    renameSync(
      path.join(home, 'Documents/Work/notes.txt'),
      path.join(home, 'Documents/Work/minutes.txt'),
    );
    rmSync(path.join(home, 'Projects'), { recursive: true });
    watch.replay(
      path.join(home, 'Documents/Invoice 7.pdf'),
      path.join(home, 'Inbox'),
      path.join(home, 'Documents/Work/notes.txt'),
      path.join(home, 'Documents/Work/minutes.txt'),
      path.join(home, 'Projects/site/index.html'),
      path.join(home, 'Projects/site'),
      path.join(home, 'Projects'),
      // Inside what is never listed: not even looked at.
      path.join(home, 'Library/Caches/com.example/cache.db'),
    );
    // Nothing is looked at until the changes settle.
    assert.deepEqual(found(index, 'invoice', home), []);
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(found(index, 'invoice', home), [
      'Documents/Invoice 7.pdf',
    ]);
    assert.deepEqual(found(index, 'scan-001', home), [
      'Inbox/Scans/scan-001.png',
    ]);
    assert.deepEqual(found(index, 'minutes', home), [
      'Documents/Work/minutes.txt',
    ]);
    assert.deepEqual(found(index, 'notes', home), []);
    assert.deepEqual(found(index, 'index.html', home), []);
    assert.deepEqual(found(index, 'projects', home), []);
    // Only the new folder was looked through, not the whole home folder.
    assert.equal(reads - before, 2);
    await index.stop();
  });

  test('a folder that became a file keeps nothing listed inside it', async () => {
    const home = newDir();
    tree(home, ['Drafts/one.txt', 'Drafts/two.txt']);
    const { index, clock, watch } = indexer(home);
    await index.start();
    await index.idle();
    rmSync(path.join(home, 'Drafts'), { recursive: true });
    writeFileSync(path.join(home, 'Drafts'), 'now a file');
    watch.replay(path.join(home, 'Drafts'));
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(found(index, 'drafts', home), ['Drafts']);
    assert.equal(index.search('drafts', null)[0]?.folder, false);
    assert.deepEqual(found(index, 'one.txt', home), []);
    await index.stop();
  });

  test('too many changes, or one it can’t place, and everything is looked through', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const { index, clock, watch } = indexer(home);
    await index.start();
    await index.idle();
    tree(home, ['b.txt']);
    // FSEvents couldn't say which path.
    watch.replay(null);
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(found(index, 'b.txt', home), ['b.txt']);
    await index.stop();
  });

  test('a change to the ignore file is put into effect everywhere', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    const ignore = new IgnoreFile(home);
    const { index, clock, watch } = indexer(home, {
      keeps: () => ignore.keeps(),
    });
    await index.start();
    await index.idle();
    assert.deepEqual(found(index, 'tax', home), [
      'Documents/Tax Return 2024.pdf',
    ]);
    writeFileSync(path.join(home, '.offlaneignore'), 'Documents/\n');
    watch.replay(path.join(home, '.offlaneignore'));
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(found(index, 'tax', home), []);
    assert.deepEqual(found(index, 'documents', home), []);
    assert.deepEqual(found(index, 'index.html', home), [
      'Projects/site/index.html',
    ]);
    await index.stop();
  });

  test('it looks through everything again each day', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const { index, clock } = indexer(home);
    await index.start();
    await index.idle();
    // Made while nothing was heard: the daily look finds it.
    tree(home, ['missed.txt']);
    rmSync(path.join(home, 'a.txt'));
    clock.advance(LOOK_EVERY_MS);
    await index.idle();
    assert.deepEqual(found(index, 'missed', home), ['missed.txt']);
    assert.deepEqual(found(index, 'a.txt', home), []);
    await index.stop();
  });

  test('folders added are looked through, and those taken off forgotten', async () => {
    const home = newDir();
    const archive = newDir();
    tree(home, ['a.txt']);
    tree(archive, ['2019/Old Plan.txt']);
    const { index, folders, watch } = indexer(home);
    await index.start();
    await index.idle();
    folders.push(archive);
    index.foldersChanged();
    await index.idle();
    assert.deepEqual(
      index.search('old plan', null).map((one) => one.path),
      [path.join(archive, '2019/Old Plan.txt')],
    );
    assert.ok(watch.watching.has(archive));
    assert.deepEqual(index.status().folders, [home, archive]);
    folders.pop();
    index.foldersChanged();
    await index.idle();
    assert.deepEqual(index.search('old plan', null), []);
    assert.ok(!watch.watching.has(archive));
    await index.stop();
  });

  test('a folder it can’t read keeps what was listed in it, and is counted', async () => {
    const home = newDir();
    tree(home, ['Mail/inbox.mbox', 'a.txt']);
    let locked = false;
    const { readFolderFromDisk } =
      await import('../../src/launcher/fileIndex/crawl');
    const { index, clock } = indexer(home, {
      read: async (folder) =>
        locked && folder.endsWith('/Mail')
          ? 'unreadable'
          : readFolderFromDisk(folder),
    });
    await index.start();
    await index.idle();
    assert.equal(index.status().unreadable, 0);
    locked = true;
    clock.advance(LOOK_EVERY_MS);
    await index.idle();
    assert.equal(index.status().unreadable, 1);
    assert.deepEqual(found(index, 'inbox', home), ['Mail/inbox.mbox']);
    await index.stop();
  });

  test('below 5 GB free it waits, writing nothing, and goes on with more', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    let free = 4 * GB;
    const { index, clock, watch } = indexer(home, {
      freeSpace: async () => free,
    });
    assert.ok(await index.start());
    await index.idle();
    assert.equal(index.status().state, 'waiting');
    assert.equal(index.status().files, 0);
    // Nothing is watched while it waits.
    assert.equal(watch.watching.size, 0);
    // A little more isn't enough.
    free = 5.5 * GB;
    clock.advance(DISK_EVERY_MS);
    await index.idle();
    assert.equal(index.status().state, 'waiting');
    free = 20 * GB;
    clock.advance(DISK_EVERY_MS);
    await index.idle();
    assert.equal(index.status().state, 'ready');
    assert.equal(index.status().files, 20);
    assert.ok(watch.watching.has(home));
    await index.stop();
  });

  test('the disk filling while it looks stops it there', async () => {
    const home = newDir();
    // Enough files that the free space is read again on the way.
    tree(
      home,
      Array.from({ length: 25_000 }, (_, at) => `many/${at % 50}/f${at}.txt`),
    );
    let reads = 0;
    const { index } = indexer(home, {
      freeSpace: async () => (++reads > 1 ? 1 * GB : 100 * GB),
    });
    await index.start();
    await index.idle();
    const status = index.status();
    assert.equal(status.state, 'waiting');
    assert.ok(status.files < 25_050, String(status.files));
    await index.stop();
  });

  test('its own folder is never listed, nor its writes heard of', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const dir = path.join(home, 'Library/Application Support/Offlane/launcher');
    let stats = 0;
    const watch = fakeWatch();
    const clock = fakeClock();
    const index = new FileIndexer({
      dir,
      home,
      folders: () => [],
      keeps: async () => keepAll,
      watch: watch.watch,
      clock,
      freeSpace: async () => 100 * GB,
      breathe: noBreath,
      stat: async (filePath) => {
        stats += 1;
        return { path: filePath, folder: false, mtime: 0 };
      },
    });
    await index.start();
    await index.idle();
    assert.deepEqual(found(index, 'file-index', home), []);
    assert.deepEqual(found(index, 'launcher', home), []);
    assert.deepEqual(found(index, 'offlane', home), [
      'Library/Application Support/Offlane',
    ]);
    watch.replay(
      path.join(dir, INDEX_FILE),
      path.join(dir, `${INDEX_FILE}-wal`),
    );
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.equal(stats, 0);
    await index.stop();
  });

  test('a database that can’t be made says so', async () => {
    const home = newDir();
    const blocked = path.join(newDir(), 'file');
    writeFileSync(blocked, '');
    const index = new FileIndexer({
      dir: path.join(blocked, 'launcher'),
      home,
      folders: () => [],
      keeps: async () => keepAll,
      watch: fakeWatch().watch,
      clock: fakeClock(),
      freeSpace: async () => 100 * GB,
    });
    assert.equal(await index.start(), false);
    assert.equal(index.status().state, 'failed');
    assert.equal(index.status().message, 'The file index couldn’t be opened.');
    assert.ok(!index.status().message?.includes(blocked));
  });
});

describe('watching a folder', () => {
  test('a change deep inside is told by its path; stopped, nothing more', async () => {
    const { watchTree } = await import('../../src/launcher/fileIndex/watch');
    const root = newDir();
    tree(root, ['a/b/']);
    const heard: (string | null)[] = [];
    let lost = false;
    const stop = watchTree(
      root,
      (filePath) => void heard.push(filePath),
      () => {
        lost = true;
      },
    );
    // The watch can take a moment to start hearing.
    const target = path.join(root, 'a/b/new.txt');
    for (let tries = 0; tries < 100 && !heard.includes(target); tries++) {
      writeFileSync(target, String(tries));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    stop();
    assert.ok(heard.includes(target), JSON.stringify(heard));
    assert.equal(lost, false);
  });

  test('a folder that isn’t there is lost at once', async () => {
    const { watchTree } = await import('../../src/launcher/fileIndex/watch');
    let lost = false;
    const stop = watchTree(
      path.join(newDir(), 'missing'),
      () => {},
      () => {
        lost = true;
      },
    );
    stop();
    assert.equal(lost, true);
  });
});

describe('the index and Spotlight together', () => {
  const home = '/Users/me';
  const record = (filePath: string) =>
    `${filePath}   kMDItemFSContentChangeDate = (null)   kMDItemContentType = public.plain-text\0`;
  const printing =
    (out: string): FileSearchOptions['spawn'] =>
    () =>
      spawn(
        process.execPath,
        [
          '-e',
          `process.stdout.write(Buffer.from('${Buffer.from(out).toString('base64')}', 'base64'))`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );

  async function search(
    query: string,
    spotlight: string[],
    indexed: string[],
    extra: FileSearchOptions = {},
  ) {
    const asked: (string | null)[] = [];
    const answers: { paths: string[]; done: boolean; note?: string }[] = [];
    await searchFiles(
      query,
      new AbortController().signal,
      (files, done, note) =>
        answers.push({
          paths: files.map(({ scored }) => scored.item.id.slice(5)),
          done,
          note,
        }),
      {
        home,
        now: () => 0,
        debounceMs: 0,
        spawn: printing(spotlight.map(record).join('')),
        isOff: async () => true,
        indexed: (_text, within) => {
          asked.push(within);
          return indexed.map((one) => ({ path: one, folder: false, mtime: 0 }));
        },
        ...extra,
      },
    );
    return { answers, asked };
  }

  test('each file once, whichever found it', async () => {
    const { answers } = await search(
      'plan',
      [`${home}/Documents/plan.txt`, `${home}/Desktop/plan.txt`],
      [`${home}/Documents/plan.txt`, `${home}/Archive/plan.txt`],
    );
    const last = answers.at(-1);
    assert.equal(last?.done, true);
    assert.deepEqual([...(last?.paths ?? [])].sort(), [
      `${home}/Archive/plan.txt`,
      `${home}/Desktop/plan.txt`,
      `${home}/Documents/plan.txt`,
    ]);
  });

  test('what the index has goes out first, before Spotlight answers', async () => {
    const { answers } = await search(
      'plan',
      [`${home}/Desktop/plan.txt`],
      [`${home}/Archive/plan.txt`],
    );
    assert.deepEqual(answers[0], {
      paths: [`${home}/Archive/plan.txt`],
      done: false,
      note: undefined,
    });
  });

  test('with Spotlight off, the index alone answers, and no note is needed', async () => {
    const { answers } = await search('plan', [], [`${home}/Archive/plan.txt`]);
    assert.deepEqual(answers.at(-1), {
      paths: [`${home}/Archive/plan.txt`],
      done: true,
      note: undefined,
    });
  });

  test('the index’s files are narrowed as Spotlight’s are', async () => {
    const { answers } = await search(
      'plan',
      [],
      [
        `${home}/Archive/plan.txt`,
        `${home}/Library/Application Support/plan.txt`,
        `${home}/site/node_modules/plan.txt`,
        `${home}/Secret/plan.txt`,
      ],
      { ignore: async () => (file) => !file.path.includes('/Secret/') },
    );
    assert.deepEqual(answers.at(-1)?.paths, [`${home}/Archive/plan.txt`]);
  });

  test('it is asked inside a folder only where the search is', async () => {
    assert.deepEqual((await search('plan', [], [])).asked, [null]);
    assert.deepEqual((await search('~/Library plan', [], [])).asked, [
      `${home}/Library`,
    ]);
  });

  test('an index that can’t be read stops no search', async () => {
    const { answers } = await search('plan', [`${home}/Desktop/plan.txt`], [], {
      indexed: () => {
        throw new Error('closed');
      },
    });
    assert.deepEqual(answers.at(-1)?.paths, [`${home}/Desktop/plan.txt`]);
  });
});
