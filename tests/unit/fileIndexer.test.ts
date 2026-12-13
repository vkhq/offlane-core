// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  existsSync,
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

import { DatabaseSync } from 'node:sqlite';

import {
  IgnoreFile,
  type KeepsFile,
} from '../../src/launcher/providers/ignore';
import type { Clock } from '../../src/launcher/scheduler';
import { crawl, readFolderFromDisk } from '../../src/launcher/fileIndex/crawl';
import {
  DISK_EVERY_MS,
  FileIndexer,
  type FileIndexerDeps,
  LOOK_EVERY_MS,
  SETTLE_MS,
} from '../../src/launcher/fileIndex/indexer';
import {
  INDEX_FILE,
  META,
  OLDER_FILE,
} from '../../src/launcher/fileIndex/layout';
import { openIndexReader } from '../../src/launcher/fileIndex/reader';
import {
  type IndexEntry,
  openIndexWriter,
} from '../../src/launcher/fileIndex/writer';
import type { WatchTree } from '../../src/launcher/fileIndex/watch';
import {
  BATCHES_PER_SAVE,
  type FileIndexProgress,
  readLookState,
} from '../../shared/launcher/fileIndex';
import { CANDIDATE_CAP, rankFiles } from '../../shared/launcher/fileRank';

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
  dir = path.join(newDir(), 'launcher'),
): {
  index: FileIndexer;
  dir: string;
  clock: ReturnType<typeof fakeClock>;
  watch: ReturnType<typeof fakeWatch>;
  folders: string[];
  reports: FileIndexProgress[];
} {
  const clock = fakeClock();
  const watch = fakeWatch();
  const folders: string[] = [];
  const reports: FileIndexProgress[] = [];
  const index = new FileIndexer({
    dir,
    home,
    folders: () => folders,
    keeps: async () => keepAll,
    watch: watch.watch,
    clock,
    freeSpace: async () => 100 * GB,
    breathe: noBreath,
    report: (progress) => void reports.push(progress),
    ...extra,
  });
  return { index, dir, clock, watch, folders, reports };
}

/** The paths the index in `dir` finds for `text`, sorted, from `home`, as
 *  the files view reads it: on a connection of its own. */
function found(dir: string, text: string, home: string): string[] {
  const reader = openIndexReader(dir);
  if (!reader) return [];
  try {
    return rankFiles(text, reader.search(text, null).found, { base: home })
      .map((one) => path.relative(home, one.path))
      .sort();
  } finally {
    reader.close();
  }
}

/** Makes the file an older Offlane kept in `dir`, of the first layout,
 *  listing `entries`. */
function olderIndex(dir: string, entries: IndexEntry[]): void {
  mkdirSync(dir, { recursive: true });
  const sql = new DatabaseSync(path.join(dir, OLDER_FILE));
  sql.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE entry (
      id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE,
      folder INTEGER NOT NULL, mtime INTEGER, seen INTEGER NOT NULL);
    CREATE VIRTUAL TABLE entry_text USING fts5(
      name, dir, content = '', contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1');
    INSERT INTO meta (key, value) VALUES ('schema', '1');
  `);
  const add = sql.prepare(
    'INSERT INTO entry (path, folder, mtime, seen) VALUES (?, ?, ?, 1)',
  );
  const text = sql.prepare(
    'INSERT INTO entry_text (rowid, name, dir) VALUES (?, ?, ?)',
  );
  for (const one of entries) {
    const { lastInsertRowid } = add.run(
      one.path,
      one.folder ? 1 : 0,
      one.mtime,
    );
    text.run(lastInsertRowid, path.basename(one.path), path.dirname(one.path));
  }
  sql.close();
}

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
  /** A writer and a reader of a new index in a folder of its own. */
  async function both() {
    const dir = newDir();
    const db = await openIndexWriter(dir, false);
    const reader = () => {
      const one = openIndexReader(dir);
      assert.ok(one);
      return one;
    };
    const names = (text: string, within: string | null = null) => {
      const read = reader();
      try {
        return rankFiles(text, read.search(text, within).found).map(
          (one) => one.name,
        );
      } finally {
        read.close();
      }
    };
    return { dir, db, reader, names };
  }

  test('a part of a name finds it, whatever its case or accents', async () => {
    const { db, names } = await both();
    db.setRoots(['/Users/me']);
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
    assert.deepEqual(names('resume'), ['Résumé Final.pdf']);
    assert.deepEqual(names('SUMÉ fin'), ['Résumé Final.pdf']);
    assert.deepEqual(names('café'), ['Café Songs']);
    assert.deepEqual(names('nothing'), []);
    // Names that start with what was typed, even a word too short for the
    // search inside names.
    assert.deepEqual(names('no'), ['notes.txt']);
    db.close();
  });

  test('a word that names a folder finds what is inside it', async () => {
    const { db, names } = await both();
    db.setRoots(['/Users/someone']);
    db.put(
      [
        { path: '/Users/someone/Offlane', folder: true, mtime: 1 },
        {
          path: '/Users/someone/Offlane/papers/Plan.md',
          folder: false,
          mtime: 1,
        },
        { path: '/Users/someone/Other/Plan.md', folder: false, mtime: 1 },
        { path: '/Users/someone/Offlane/notes.txt', folder: false, mtime: 1 },
      ],
      1,
    );
    assert.deepEqual(names('offlane plan'), ['Plan.md']);
    // The folder looked in is never found by its own name: it holds all.
    assert.deepEqual(names('someone plan'), []);
    db.close();
  });

  test('a search looks only inside the folder asked', async () => {
    const { db, reader } = await both();
    db.put(
      [
        { path: '/Users/me/Documents/plan.txt', folder: false, mtime: 1 },
        { path: '/Users/me/Documents2/plan.txt', folder: false, mtime: 1 },
        { path: '/Volumes/Archive/plan.txt', folder: false, mtime: 1 },
      ],
      1,
    );
    const read = reader();
    assert.deepEqual(
      read.search('plan', '/Users/me/Documents').found.map((one) => one.path),
      ['/Users/me/Documents/plan.txt'],
    );
    assert.equal(read.search('plan', null).found.length, 3);
    read.close();
    db.close();
  });

  test(`at most ${CANDIDATE_CAP} candidates, and it says there were more`, async () => {
    const { db, reader } = await both();
    const many: IndexEntry[] = Array.from(
      { length: CANDIDATE_CAP + 100 },
      (_, at) => ({
        path: `/r/${at % 100}/a report ${at}.txt`,
        folder: false,
        mtime: at,
      }),
    );
    for (let at = 0; at < many.length; at += 1000) {
      db.put(many.slice(at, at + 1000), 1);
    }
    const read = reader();
    const { found: some, capped } = read.search('report', null);
    assert.equal(some.length, CANDIDATE_CAP);
    assert.equal(capped, true);
    assert.equal(read.search('report 5099', null).capped, false);
    read.close();
    db.close();
  });

  test('the newest files, never a folder', async () => {
    const { db, reader } = await both();
    db.put(
      [
        { path: '/r/old.txt', folder: false, mtime: 1 },
        { path: '/r/new', folder: true, mtime: 9 },
        { path: '/r/new/newest.txt', folder: false, mtime: 8 },
        { path: '/r/none.txt', folder: false, mtime: null },
      ],
      1,
    );
    const read = reader();
    assert.deepEqual(
      read.newest(10, null).map((one) => one.name),
      ['newest.txt', 'old.txt'],
    );
    assert.deepEqual(
      read.newest(10, '/r/new').map((one) => one.name),
      ['newest.txt'],
    );
    read.close();
    db.close();
  });

  test('a folder forgotten takes all inside it, and nothing beside it', async () => {
    const { db, names } = await both();
    const entries: IndexEntry[] = [
      { path: '/a/b', folder: true, mtime: 1 },
      { path: '/a/b/one.txt', folder: false, mtime: 1 },
      { path: '/a/b/c/two.txt', folder: false, mtime: 1 },
      { path: '/a/bb/three.txt', folder: false, mtime: 1 },
      { path: '/a/b.txt', folder: false, mtime: 1 },
    ];
    db.put(entries, 1);
    assert.equal(db.count(), 5);
    db.removeInside('/a/b');
    assert.ok(db.get('/a/b'));
    assert.equal(db.count(), 3);
    db.removeTree('/a/b');
    assert.equal(db.get('/a/b'), null);
    assert.deepEqual(names('three'), ['three.txt']);
    assert.equal(db.count(), 2);
    // Nothing gone is found by its name.
    assert.deepEqual(names('one.txt'), []);
    db.close();
  });

  test('what a look didn’t see is swept away, but not what it couldn’t read', async () => {
    const { db } = await both();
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

  test('the same batch written twice lists nothing twice', async () => {
    const { db } = await both();
    const batch: IndexEntry[] = [
      { path: '/r/a.txt', folder: false, mtime: 1 },
      { path: '/r/b', folder: true, mtime: 1 },
    ];
    db.put(batch, 1);
    db.put(batch, 1);
    assert.equal(db.count(), 2);
    db.close();
  });

  test('a file that isn’t the index’s own is made afresh', async () => {
    const dir = newDir();
    writeFileSync(path.join(dir, INDEX_FILE), 'not a database');
    const db = await openIndexWriter(dir, false);
    assert.equal(db.count(), 0);
    db.close();
  });

  test('the reader writes nothing, and makes nothing when there is none', async () => {
    const dir = newDir();
    assert.equal(openIndexReader(dir), null);
    assert.deepEqual(readdirSync(dir), []);
    const db = await openIndexWriter(dir, false);
    db.put([{ path: '/r/a.txt', folder: false, mtime: 1 }], 1);
    const reader = openIndexReader(dir);
    assert.ok(reader);
    // Its connection refuses a write, whatever is asked of it.
    const sql = (reader as unknown as { sql: DatabaseSync }).sql;
    assert.throws(() => sql.exec('DELETE FROM entry'));
    assert.equal(db.count(), 1);
    reader.close();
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

  test('never reads inside the Music or TV app’s library', async () => {
    const home = newDir();
    tree(home, [
      'Music/Mixes/Summer.mp3',
      'Music/Music/Music Library.musiclibrary/Library.musicdb',
      'Music/Music/Media.localized/Music/Artist/Song.m4a',
      'Music/iTunes/iTunes Library.itl',
      'Movies/TV/TV Library.tvlibrary/Library.tvdb',
      'Movies/Holiday.mov',
    ]);
    const reads: string[] = [];
    const seen: string[] = [];
    await crawl(home, {
      read: (folder) => {
        reads.push(path.relative(home, folder));
        return readFolderFromDisk(folder);
      },
      keeps: keepAll,
      put: (entries) =>
        void seen.push(...entries.map((one) => path.relative(home, one.path))),
      unreadable: () => {},
      stopped: () => false,
      breathe: noBreath,
    });
    // Each library's folder is found by name, and nothing in it is read.
    assert.deepEqual(reads.sort(), ['', 'Movies', 'Music', 'Music/Mixes']);
    assert.deepEqual(seen.sort(), [
      'Movies',
      'Movies/Holiday.mov',
      'Movies/TV',
      'Music',
      'Music/Mixes',
      'Music/Mixes/Summer.mp3',
      'Music/Music',
      'Music/iTunes',
    ]);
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
    assert.equal(index.progress().state, 'off');
    assert.equal(existsSync(dir), false);
    assert.ok(await index.start());
    await index.idle();
    const progress = index.progress();
    assert.equal(progress.state, 'ready');
    // The fixture's files and folders, without ~/Library and what is
    // never listed.
    assert.equal(progress.files, 12);
    assert.ok(progress.bytes > 0);
    assert.equal(progress.firstLook, false);
    assert.equal(progress.answers, 'current');
    assert.ok(readdirSync(dir).includes(INDEX_FILE));
    assert.deepEqual(found(dir, 'tax', home), [
      'Documents/Tax Return 2024.pdf',
    ]);
    // A package is found as one file; nothing in it is.
    assert.deepEqual(found(dir, 'quarterly', home), [
      'Documents/Work/Quarterly Report.key',
    ]);
    assert.deepEqual(found(dir, 'left-pad', home), []);
    assert.deepEqual(found(dir, 'thumbs', home), []);
    // The home folder's Library holds apps' own files: never listed.
    assert.deepEqual(found(dir, 'settings', home), []);
    await index.stop();
  });

  test('turned off, what it listed is kept for when it is on again', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    const { index, dir } = indexer(home);
    await index.start();
    await index.idle();
    await index.stop();
    assert.equal(index.progress().state, 'off');
    // Still read for searches while it is off.
    assert.deepEqual(found(dir, 'tax', home), [
      'Documents/Tax Return 2024.pdf',
    ]);
    await index.start();
    assert.equal(index.progress().files, 12);
    await index.idle();
    await index.stop();
  });

  test('erased, nothing of it is left on disk, of any layout', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    const { index, dir, watch } = indexer(home);
    await index.start();
    await index.idle();
    writeFileSync(path.join(dir, 'file-index-3.db'), 'a newer one');
    writeFileSync(path.join(dir, 'other.json'), '{}');
    await index.erase();
    assert.deepEqual(readdirSync(dir), ['other.json']);
    assert.equal(watch.watching.size, 0);
    assert.deepEqual(index.progress(), {
      state: 'off',
      files: 0,
      bytes: 0,
      unreadable: 0,
      firstLook: false,
      answers: null,
    });
  });

  test('erased during a look, the look stops and nothing is left', async () => {
    const home = newDir();
    tree(
      home,
      Array.from({ length: 3000 }, (_, at) => `many/${at % 30}/f${at}.txt`),
    );
    let erasing: Promise<void> | null = null;
    let reads = 0;
    const { index, dir } = indexer(home, {
      read: async (folder) => {
        reads += 1;
        if (reads === 10) erasing = index.erase();
        return readFolderFromDisk(folder);
      },
    });
    await index.start();
    await index.idle();
    await erasing;
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(index.progress().state, 'off');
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
    const { index, dir, clock, watch } = indexer(home, {
      read: async (folder) => {
        reads += 1;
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
      path.join(home, 'Library/Application Support/Example/settings.json'),
    );
    // Nothing is looked at until the changes settle.
    assert.deepEqual(found(dir, 'invoice', home), []);
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(found(dir, 'invoice', home), ['Documents/Invoice 7.pdf']);
    assert.deepEqual(found(dir, 'scan-001', home), [
      'Inbox/Scans/scan-001.png',
    ]);
    assert.deepEqual(found(dir, 'minutes', home), [
      'Documents/Work/minutes.txt',
    ]);
    assert.deepEqual(found(dir, 'notes', home), []);
    assert.deepEqual(found(dir, 'index.html', home), []);
    assert.deepEqual(found(dir, 'projects', home), []);
    assert.deepEqual(found(dir, 'settings', home), []);
    // Only the new folder was looked through, not the whole home folder.
    assert.equal(reads - before, 2);
    await index.stop();
  });

  test('a folder that became a file keeps nothing listed inside it', async () => {
    const home = newDir();
    tree(home, ['Drafts/one.txt', 'Drafts/two.txt']);
    const { index, dir, clock, watch } = indexer(home);
    await index.start();
    await index.idle();
    rmSync(path.join(home, 'Drafts'), { recursive: true });
    writeFileSync(path.join(home, 'Drafts'), 'now a file');
    watch.replay(path.join(home, 'Drafts'));
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(found(dir, 'drafts', home), ['Drafts']);
    const reader = openIndexReader(dir);
    assert.equal(reader?.search('drafts', null).found[0]?.folder, false);
    reader?.close();
    assert.deepEqual(found(dir, 'one.txt', home), []);
    await index.stop();
  });

  test('too many changes, or one it can’t place, and everything is looked through', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const { index, dir, clock, watch } = indexer(home);
    await index.start();
    await index.idle();
    tree(home, ['b.txt']);
    // FSEvents couldn't say which path.
    watch.replay(null);
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(found(dir, 'b.txt', home), ['b.txt']);
    await index.stop();
  });

  test('a change to the ignore file is put into effect everywhere', async () => {
    const home = newDir();
    tree(home, FIXTURE);
    const ignore = new IgnoreFile(home);
    const { index, dir, clock, watch } = indexer(home, {
      keeps: () => ignore.keeps(),
    });
    await index.start();
    await index.idle();
    assert.deepEqual(found(dir, 'tax', home), [
      'Documents/Tax Return 2024.pdf',
    ]);
    writeFileSync(path.join(home, '.offlaneignore'), 'Documents/\n');
    watch.replay(path.join(home, '.offlaneignore'));
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(found(dir, 'tax', home), []);
    assert.deepEqual(found(dir, 'documents', home), []);
    assert.deepEqual(found(dir, 'index.html', home), [
      'Projects/site/index.html',
    ]);
    await index.stop();
  });

  test('it looks through everything again each day', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const { index, dir, clock } = indexer(home);
    await index.start();
    await index.idle();
    // Made while nothing was heard: the daily look finds it.
    tree(home, ['missed.txt']);
    rmSync(path.join(home, 'a.txt'));
    clock.advance(LOOK_EVERY_MS);
    await index.idle();
    assert.deepEqual(found(dir, 'missed', home), ['missed.txt']);
    assert.deepEqual(found(dir, 'a.txt', home), []);
    await index.stop();
  });

  test('asked to look again, it does at once', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const { index, dir } = indexer(home);
    await index.start();
    await index.idle();
    tree(home, ['missed.txt']);
    index.lookAgain();
    await index.idle();
    assert.deepEqual(found(dir, 'missed', home), ['missed.txt']);
    await index.stop();
  });

  test('folders added are looked through, and those taken off forgotten', async () => {
    const home = newDir();
    const archive = newDir();
    tree(home, ['a.txt']);
    tree(archive, ['2019/Old Plan.txt']);
    const { index, dir, folders, watch } = indexer(home);
    await index.start();
    await index.idle();
    folders.push(archive);
    index.foldersChanged();
    await index.idle();
    assert.deepEqual(found(dir, 'old plan', archive), ['2019/Old Plan.txt']);
    assert.ok(watch.watching.has(archive));
    folders.pop();
    index.foldersChanged();
    await index.idle();
    assert.deepEqual(found(dir, 'old plan', archive), []);
    assert.ok(!watch.watching.has(archive));
    await index.stop();
  });

  test('a folder added inside the home folder’s Library is looked in', async () => {
    const home = newDir();
    tree(home, ['a.txt', 'Library/Mobile Documents/Notes/idea.txt']);
    const { index, dir, folders } = indexer(home);
    folders.push(path.join(home, 'Library/Mobile Documents'));
    await index.start();
    await index.idle();
    assert.deepEqual(found(dir, 'idea', home), [
      'Library/Mobile Documents/Notes/idea.txt',
    ]);
    await index.stop();
  });

  test('a folder it can’t read keeps what was listed in it, and is counted', async () => {
    const home = newDir();
    tree(home, ['Mail/inbox.mbox', 'a.txt']);
    let locked = false;
    const { index, dir, clock } = indexer(home, {
      read: async (folder) =>
        locked && folder.endsWith('/Mail')
          ? 'unreadable'
          : readFolderFromDisk(folder),
    });
    await index.start();
    await index.idle();
    assert.equal(index.progress().unreadable, 0);
    locked = true;
    clock.advance(LOOK_EVERY_MS);
    await index.idle();
    assert.equal(index.progress().unreadable, 1);
    assert.deepEqual(found(dir, 'inbox', home), ['Mail/inbox.mbox']);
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
    assert.equal(index.progress().state, 'waiting');
    assert.equal(index.progress().files, 0);
    // Nothing is watched while it waits.
    assert.equal(watch.watching.size, 0);
    // A little more isn't enough.
    free = 5.5 * GB;
    clock.advance(DISK_EVERY_MS);
    await index.idle();
    assert.equal(index.progress().state, 'waiting');
    free = 20 * GB;
    clock.advance(DISK_EVERY_MS);
    await index.idle();
    assert.equal(index.progress().state, 'ready');
    assert.equal(index.progress().files, 12);
    assert.ok(watch.watching.has(home));
    await index.stop();
  });

  test('the disk filling while it looks stops it there, to carry on later', async () => {
    const home = newDir();
    // Enough files that the free space is read again on the way.
    tree(
      home,
      Array.from({ length: 25_000 }, (_, at) => `many/${at % 50}/f${at}.txt`),
    );
    let reads = 0;
    let full = true;
    const { index, clock } = indexer(home, {
      freeSpace: async () => (++reads > 1 && full ? 1 * GB : 100 * GB),
    });
    await index.start();
    await index.idle();
    const progress = index.progress();
    assert.equal(progress.state, 'waiting');
    assert.ok(progress.files < 25_051, String(progress.files));
    full = false;
    clock.advance(DISK_EVERY_MS);
    await index.idle();
    assert.equal(index.progress().state, 'ready');
    assert.equal(index.progress().files, 25_051);
    await index.stop();
  });

  test('its own folder is never listed, nor its writes heard of', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const own = path.join(home, 'Offlane Data/launcher');
    let stats = 0;
    const { index, clock, watch } = indexer(
      home,
      {
        stat: async (filePath) => {
          stats += 1;
          return { path: filePath, folder: false, mtime: 0 };
        },
      },
      own,
    );
    await index.start();
    await index.idle();
    assert.deepEqual(found(own, 'file-index', home), []);
    assert.deepEqual(found(own, 'launcher', home), []);
    assert.deepEqual(found(own, 'offlane', home), ['Offlane Data']);
    watch.replay(
      path.join(own, INDEX_FILE),
      path.join(own, `${INDEX_FILE}-wal`),
    );
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.equal(stats, 0);
    await index.stop();
  });

  test('a database that can’t be made says so, without a path', async () => {
    const home = newDir();
    const blocked = path.join(newDir(), 'file');
    writeFileSync(blocked, '');
    const { index } = indexer(home, {}, path.join(blocked, 'launcher'));
    assert.equal(await index.start(), false);
    assert.equal(index.progress().state, 'failed');
    assert.equal(
      index.progress().message,
      'The file index couldn’t be opened.',
    );
    assert.ok(!index.progress().message?.includes(blocked));
  });

  test('it says how it is getting on at once when its state changes, else every 500 ms at most', async () => {
    const home = newDir();
    tree(
      home,
      Array.from({ length: 5000 }, (_, at) => `many/${at % 10}/f${at}.txt`),
    );
    const { index, reports, clock } = indexer(home);
    await index.start();
    await index.idle();
    const states = reports.map((one) => one.state);
    assert.equal(states[0], 'starting');
    assert.ok(states.includes('looking'));
    assert.equal(states.at(-1), 'ready');
    // The clock didn't move: only changes of state went out, not each of
    // the five batches.
    assert.ok(reports.length < 8, String(reports.length));
    assert.equal(reports.at(-1)?.files, 5011);
    // The first look's "so far" is said while it runs, and not after.
    assert.ok(reports.some((one) => one.state === 'looking' && one.firstLook));
    assert.equal(reports.at(-1)?.firstLook, false);
    // Half a second on, a batch's count goes out by itself.
    const before = reports.length;
    tree(home, ['late.txt']);
    index.lookAgain();
    clock.advance(500);
    await index.idle();
    assert.ok(reports.length > before);
    await index.stop();
  });
});

describe('a look stopped part way', () => {
  /** A home folder of 60 folders of 100 files: 6,060 to list, in batches
   *  of 1,000. */
  function bigHome(): string {
    const home = newDir();
    tree(
      home,
      Array.from({ length: 6000 }, (_, at) => `f${at % 60}/file ${at}.txt`),
    );
    return home;
  }

  /** Every path the index lists, as each is listed once. */
  function listedIn(dir: string): string[] {
    const sql = new DatabaseSync(path.join(dir, INDEX_FILE), {
      readOnly: true,
    });
    try {
      return (
        sql
          .prepare(
            "SELECT f.path || '/' || e.name AS p FROM entry e JOIN folder f ON f.id = e.parent",
          )
          .all() as { p: string }[]
      ).map((row) => row.p);
    } finally {
      sql.close();
    }
  }

  test('carries on from the folders it saved, and lists nothing twice', async () => {
    const home = bigHome();
    const dir = path.join(newDir(), 'launcher');
    let reads = 0;
    let stopping: Promise<void> | null = null;
    const first = indexer(
      home,
      {
        read: async (folder) => {
          reads += 1;
          return readFolderFromDisk(folder);
        },
        // Stopped once three batches are written, as the core stops.
        breathe: async () => {
          if (!stopping && first.index.progress().files >= 3000) {
            stopping = first.index.stop();
          }
        },
      },
      dir,
    );
    await first.index.start();
    await first.index.idle();
    await stopping;
    const listedBefore = listedIn(dir).length;
    assert.ok(
      listedBefore >= 3000 && listedBefore < 6060,
      String(listedBefore),
    );
    const readBefore = reads;

    const second = indexer(
      home,
      {
        read: async (folder) => {
          reads += 1;
          return readFolderFromDisk(folder);
        },
      },
      dir,
    );
    await second.index.start();
    // Carried on, so the count carries on too.
    assert.ok(second.index.progress().files >= listedBefore);
    await second.index.idle();
    const all = listedIn(dir);
    assert.equal(all.length, 6060);
    assert.equal(new Set(all).size, 6060);
    assert.equal(second.index.progress().files, 6060);
    // Only the folders not yet read were read again, with the one under way.
    assert.ok(reads - readBefore < 61 - 25, String(reads - readBefore));
    // A whole look: nothing is left to carry on.
    const db = await openIndexWriter(dir, false);
    assert.equal(db.meta(META.look), null);
    assert.ok(db.meta(META.looked));
    db.close();
    await second.index.stop();
  });

  test('stopped between a batch and its save, nothing is lost and nothing listed twice', async () => {
    const home = bigHome();
    const dir = path.join(newDir(), 'launcher');
    // Where a look is is saved every BATCHES_PER_SAVE batches: a crash
    // after a batch but before that save leaves an older saved place.
    assert.ok(BATCHES_PER_SAVE > 4);
    let crashed = false;
    const first = indexer(
      home,
      {
        breathe: async () => {
          if (!crashed && first.index.progress().files >= 4000) {
            crashed = true;
            // As a crash would: the database is closed, nothing more is
            // saved. The batches written stay.
            const internal = first.index as unknown as {
              db: { close(): void } | null;
              halt(): void;
            };
            internal.halt();
          }
        },
      },
      dir,
    );
    await first.index.start();
    await first.index.idle();
    const second = indexer(home, {}, dir);
    await second.index.start();
    await second.index.idle();
    const all = listedIn(dir);
    assert.equal(all.length, 6060);
    assert.equal(new Set(all).size, 6060);
    await second.index.stop();
  });

  test('what it saves is where it can carry on from', async () => {
    const home = bigHome();
    const dir = path.join(newDir(), 'launcher');
    let stopping: Promise<void> | null = null;
    const first = indexer(
      home,
      {
        breathe: async () => {
          if (!stopping && first.index.progress().files >= 2000) {
            stopping = first.index.stop();
          }
        },
      },
      dir,
    );
    await first.index.start();
    await first.index.idle();
    await stopping;
    const db = await openIndexWriter(dir, false);
    const look = readLookState(db.meta(META.look));
    db.close();
    assert.ok(look);
    assert.equal(look.current, home);
    assert.ok(look.pending.length > 0);
    assert.ok(look.pending.every((one) => one.startsWith(`${home}/`)));
  });
});

describe('an index an older Offlane kept', () => {
  test('is copied into the current layout while it still answers, then deleted', async () => {
    const home = newDir();
    tree(home, ['Documents/Tax Return 2024.pdf', 'b.txt']);
    const dir = path.join(newDir(), 'launcher');
    // The older index lists a file that is no longer there too.
    olderIndex(dir, [
      { path: path.join(home, 'Documents'), folder: true, mtime: 1 },
      {
        path: path.join(home, 'Documents/Tax Return 2024.pdf'),
        folder: false,
        mtime: 1,
      },
      { path: path.join(home, 'gone.txt'), folder: false, mtime: 1 },
    ]);
    // Before anything starts, the older file answers. The search is for a
    // long word: a short one can be in the temporary folder’s random name,
    // and then every file under it matches.
    const before = openIndexReader(dir);
    assert.equal(before?.answers, 'older');
    assert.deepEqual(
      before?.search('return', null).found.map((one) => one.name),
      ['Tax Return 2024.pdf'],
    );
    before?.close();

    let duringCopy: { answers?: string; found: string[] } | null = null;
    const { index, reports } = indexer(
      home,
      {
        breathe: async () => {
          if (duringCopy || index.progress().state !== 'converting') return;
          // Copied, but not yet whole: the older file still answers.
          const reader = openIndexReader(dir);
          duringCopy = {
            answers: reader?.answers,
            found: found(dir, 'return', home),
          };
          reader?.close();
        },
      },
      dir,
    );
    await index.start();
    await index.idle();
    assert.deepEqual(duringCopy, {
      answers: 'older',
      found: ['Documents/Tax Return 2024.pdf'],
    });
    assert.ok(reports.some((one) => one.state === 'converting'));
    // Swapped: the current file answers, and the older one is gone.
    assert.ok(!existsSync(path.join(dir, OLDER_FILE)));
    assert.equal(openIndexReader(dir)?.answers, 'current');
    assert.deepEqual(found(dir, 'return', home), [
      'Documents/Tax Return 2024.pdf',
    ]);
    // What is no longer on disk went with the look after.
    assert.deepEqual(found(dir, 'gone', home), []);
    assert.deepEqual(found(dir, 'b.txt', home), ['b.txt']);
    // Copied whole: no "so far" for someone who had an index already.
    assert.ok(!reports.some((one) => one.firstLook));
    await index.stop();
  });

  test('copying stopped part way carries on, listing nothing twice', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const dir = path.join(newDir(), 'launcher');
    olderIndex(
      dir,
      Array.from({ length: 2500 }, (_, at) => ({
        path: path.join(home, `old/${at}.txt`),
        folder: false,
        mtime: at,
      })),
    );
    let stopping: Promise<void> | null = null;
    const first = indexer(
      home,
      {
        breathe: async () => {
          if (!stopping && first.index.progress().state === 'converting') {
            stopping = first.index.stop();
          }
        },
      },
      dir,
    );
    await first.index.start();
    await first.index.idle();
    await stopping;
    assert.ok(existsSync(path.join(dir, OLDER_FILE)));
    const db = await openIndexWriter(dir, true);
    assert.equal(db.meta(META.copiedTo), '1000');
    assert.equal(db.meta(META.complete), '0');
    db.close();
    // Carried on by the next start: copied, swapped, then looked through.
    const second = indexer(home, {}, dir);
    await second.index.start();
    await second.index.idle();
    assert.ok(!existsSync(path.join(dir, OLDER_FILE)));
    assert.equal(second.index.progress().files, 1);
    await second.index.stop();
  });

  test('one that can’t be read is of no use, and goes once a look has filled the new one', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const dir = path.join(newDir(), 'launcher');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, OLDER_FILE), 'not a database');
    const { index } = indexer(home, {}, dir);
    await index.start();
    await index.idle();
    assert.ok(!existsSync(path.join(dir, OLDER_FILE)));
    assert.deepEqual(found(dir, 'a.txt', home), ['a.txt']);
    await index.stop();
  });

  test('a newer layout’s file is left alone', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const dir = path.join(newDir(), 'launcher');
    olderIndex(dir, [
      { path: path.join(home, 'a.txt'), folder: false, mtime: 1 },
    ]);
    writeFileSync(path.join(dir, 'file-index-3.db'), 'a newer Offlane’s');
    const { index } = indexer(home, {}, dir);
    await index.start();
    await index.idle();
    await index.stop();
    assert.ok(readdirSync(dir).includes('file-index-3.db'));
    assert.ok(!readdirSync(dir).includes(OLDER_FILE));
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
