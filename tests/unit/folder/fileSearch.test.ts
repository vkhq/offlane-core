// SPDX-License-Identifier: GPL-3.0-or-later
// File search and the Offlane folder: `data` always listed, of `support`
// only what people write themselves, Offlane's own writes there causing no
// work, and a folder chosen, moved or no longer used looked at alone. Every
// folder here is a temporary one, made for the test.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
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
  LISTED_IN_SUPPORT,
  leftOutOfSearch,
  placesToLookAgain,
  searchedFolder,
  searchedFolderInUse,
  searchRoots,
} from '../../../shared/folder/fileSearch';
import { MAX_INDEX_FOLDERS } from '../../../shared/launcher/fileIndex';
import { checkToIndexProcess } from '../../../shared/launcher/fileIndexMessages';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';
import { readFolderFromDisk } from '../../../src/launcher/fileIndex/crawl';
import {
  FileIndexer,
  type FileIndexerDeps,
  SETTLE_MS,
} from '../../../src/launcher/fileIndex/indexer';
import { INDEX_FILE, META } from '../../../src/launcher/fileIndex/layout';
import type {
  FileEvent,
  FileEvents,
  WatchTree,
} from '../../../src/launcher/fileIndex/watch';
import type { IndexEntry } from '../../../src/launcher/fileIndex/writer';
import { IgnoreFile } from '../../../src/launcher/providers/ignore';
import type { Clock } from '../../../src/launcher/scheduler';
import { DuplicateFinder } from '../../../src/tidy/duplicates';

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A new empty folder, by its real path: on macOS the temporary folder is
 *  reached through a link. */
function newDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'olx-search-')));
  made.push(dir);
  return dir;
}

/** Writes each file (a path ending in "/" is a folder) under `root`. */
function tree(root: string, files: readonly string[]): void {
  for (const one of files) {
    const full = path.join(root, one);
    if (one.endsWith('/')) mkdirSync(full, { recursive: true });
    else {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, one);
    }
  }
}

/** An Offlane folder's parts, as one is laid out once in use. */
const FOLDER = [
  'data/Film.mp4',
  'data/Exports/Clip.mov',
  'support/README.txt',
  'support/version.json',
  'support/contents.json',
  'support/settings.json',
  'support/learnt.locked',
  'support/scripts/hello.sh',
  'support/extensions/one/manifest.json',
  'support/widgets/clock/manifest.json',
  'support/snippets/3f/3fabcdef.locked',
  'support/pad/9a/9a12.locked',
  'support/history/2026/2026-12-13.locked',
  'support/quicklinks/q1.json',
  // A kind a later Offlane added.
  'support/stickers/s1.json',
];

describe('the Offlane folder’s rules for file search', () => {
  const folder = searchedFolder('/Users/me/Offlane');

  test('a folder is a plain absolute path, never the top of the disk', () => {
    assert.deepEqual(searchedFolder('/Users/me/Offlane/'), folder);
    assert.equal(folder?.data, '/Users/me/Offlane/data');
    assert.equal(folder?.support, '/Users/me/Offlane/support');
    assert.equal(folder?.ignore, '/Users/me/Offlane/support/ignore');
    for (const bad of [null, undefined, '', 'Offlane', '/', '/a/../b', 7]) {
      assert.equal(searchedFolder(bad), null, String(bad));
    }
  });

  test('of support, only what people write themselves is listed', () => {
    assert.deepEqual(LISTED_IN_SUPPORT, ['scripts', 'extensions', 'widgets']);
    const out = (relative: string) =>
      leftOutOfSearch(`/Users/me/Offlane/${relative}`, folder);
    for (const kept of [
      'support',
      'support/scripts',
      'support/scripts/hello.sh',
      'support/extensions/one/manifest.json',
      'support/widgets',
      'data',
      'data/Film.mp4',
      'supportive/notes.txt',
    ]) {
      assert.equal(out(kept), false, kept);
    }
    for (const left of [
      'support/ignore',
      'support/README.txt',
      'support/snippets',
      'support/snippets/3f/3fabcdef.locked',
      'support/history/2026/2026-12-13.locked',
      'support/stickers/s1.json',
      'support/.contents.json.tmp',
      'support/Scripts/hello.sh',
    ]) {
      assert.equal(out(left), true, left);
    }
  });

  test('it goes by the chosen folder’s path, never by a name', () => {
    assert.equal(
      leftOutOfSearch('/Users/me/Projects/support/snippets/a.txt', folder),
      false,
    );
    assert.equal(
      leftOutOfSearch('/Users/me/Offlane/support/snippets/a', null),
      false,
    );
  });

  test('data is looked in where nothing else holds it, without taking a place', () => {
    const home = '/Users/me';
    assert.deepEqual(searchRoots(home, [], folder), [home]);
    assert.deepEqual(searchRoots(home, [], null), [home]);
    const away = searchedFolder('/Volumes/Work/Offlane');
    assert.deepEqual(searchRoots(home, [], away), [
      home,
      '/Volumes/Work/Offlane/data',
    ]);
    // Inside the home folder's Library, which the home folder's look
    // leaves out.
    const library = searchedFolder('/Users/me/Library/Offlane');
    assert.deepEqual(searchRoots(home, [], library), [
      home,
      '/Users/me/Library/Offlane/data',
    ]);
    // Every place the person may add is taken: data is still looked in.
    const added = Array.from(
      { length: MAX_INDEX_FOLDERS },
      (_, at) => `/Volumes/Disk${at}`,
    );
    const roots = searchRoots(home, added, away);
    assert.equal(roots.length, MAX_INDEX_FOLDERS + 2);
    assert.equal(roots.at(-1), '/Volumes/Work/Offlane/data');
    // The whole folder added holds its data already.
    assert.deepEqual(searchRoots(home, ['/Volumes/Work/Offlane'], away), [
      home,
      '/Volumes/Work/Offlane',
    ]);
  });

  test('a folder added inside what support leaves out is not looked in', () => {
    const away = searchedFolder('/Volumes/Work/Offlane');
    assert.deepEqual(
      searchRoots(
        '/Users/me',
        [
          '/Volumes/Work/Offlane/support/snippets',
          '/Volumes/Work/Offlane/support/scripts',
        ],
        away,
      ),
      [
        '/Users/me',
        '/Volumes/Work/Offlane/support/scripts',
        '/Volumes/Work/Offlane/data',
      ],
    );
  });

  test('a change looks again only at the old place and the new one', () => {
    const home = '/Users/me';
    const away = searchedFolder('/Volumes/Work/Offlane');
    assert.deepEqual(placesToLookAgain(null, folder, [home]), [
      '/Users/me/Offlane',
    ]);
    assert.deepEqual(
      placesToLookAgain(folder, away, searchRoots(home, [], away)),
      ['/Users/me/Offlane', '/Volumes/Work/Offlane/data'],
    );
    // The old data, looked in on its own, is no longer: it is forgotten
    // with the folder looked in, not looked at.
    assert.deepEqual(placesToLookAgain(away, null, [home]), []);
    const inside = searchedFolder('/Users/me/Offlane/Inner');
    assert.deepEqual(placesToLookAgain(inside, folder, [home]), [
      '/Users/me/Offlane',
    ]);
  });
});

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
  const watching = new Map<string, (filePath: string | null) => void>();
  const watch: WatchTree = (folder, changed) => {
    watching.set(folder, changed);
    return () => {
      if (watching.get(folder) === changed) watching.delete(folder);
    };
  };
  return {
    watch,
    watching,
    replay(...paths: string[]) {
      for (const one of paths) {
        const root = [...watching.keys()]
          .filter((folder) => one.startsWith(`${folder}/`))
          .sort((a, b) => b.length - a.length)[0];
        if (root) watching.get(root)?.(one);
      }
    },
  };
}

/** macOS's numbered changes, kept by the test. */
function fakeEvents() {
  let latest = 1000;
  const streams: { folders: string[]; heard: (e: FileEvent[]) => void }[] = [];
  const events: FileEvents = {
    latestId: () => latest,
    volume: () => 'VOL-A',
    watch(folders, _since, heard) {
      const stream = { folders: [...folders], heard };
      streams.push(stream);
      return () => {
        streams.splice(streams.indexOf(stream), 1);
      };
    },
  };
  return { events, streams };
}

/** An indexer of `home`, whose Offlane folder the test sets, counting
 *  each folder read and each path looked at. */
function indexer(home: string, extra: Partial<FileIndexerDeps> = {}) {
  const dir = path.join(newDir(), 'launcher');
  const clock = fakeClock();
  const watch = fakeWatch();
  const state = { offlane: null as string | null };
  const reads: string[] = [];
  const stats: string[] = [];
  const index = new FileIndexer({
    dir,
    home,
    folders: () => [],
    offlane: () => state.offlane,
    keeps: async () => () => true,
    watch: watch.watch,
    clock,
    freeSpace: async () => 100 * 1024 ** 3,
    breathe: async () => {},
    read: async (folder) => {
      reads.push(folder);
      return readFolderFromDisk(folder);
    },
    stat: async (filePath): Promise<IndexEntry | null> => {
      stats.push(filePath);
      const { lstat } = await import('node:fs/promises');
      const info = await lstat(filePath).catch(() => null);
      return info
        ? { path: filePath, folder: info.isDirectory(), mtime: 1 }
        : null;
    },
    ...extra,
  });
  return { index, dir, clock, watch, state, reads, stats };
}

/** Every path the index in `dir` lists. */
function listed(dir: string): Set<string> {
  const sql = new DatabaseSync(path.join(dir, INDEX_FILE), { readOnly: true });
  try {
    const rows = sql
      .prepare(
        `SELECT f.path AS folder, e.name AS name
           FROM entry e JOIN folder f ON f.id = e.parent`,
      )
      .all() as { folder: string; name: string }[];
    return new Set(rows.map((row) => path.join(row.folder, row.name)));
  } finally {
    sql.close();
  }
}

function metaOf(dir: string, key: string): string | null {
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

/** What of `relative` the index lists, from `root`. */
function listedOf(dir: string, root: string, relative: readonly string[]) {
  const all = listed(dir);
  return relative.filter((one) => all.has(path.join(root, one)));
}

const SUPPORT_LISTED = [
  'support',
  'support/scripts',
  'support/scripts/hello.sh',
  'support/extensions/one/manifest.json',
  'support/widgets/clock/manifest.json',
];
const SUPPORT_SKIPPED = [
  'support/README.txt',
  'support/version.json',
  'support/contents.json',
  'support/learnt.locked',
  'support/snippets',
  'support/snippets/3f/3fabcdef.locked',
  'support/pad/9a/9a12.locked',
  'support/history/2026/2026-12-13.locked',
  'support/quicklinks/q1.json',
  'support/stickers/s1.json',
];

describe('the file index and the Offlane folder', () => {
  test('lists data and what people write in support, and nothing else of it', async () => {
    const home = newDir();
    tree(home, ['Documents/report.txt', 'Projects/support/snippets/mine.txt']);
    const folder = path.join(home, 'Offlane');
    tree(folder, FOLDER);
    const { index, dir, state, reads } = indexer(home);
    state.offlane = folder;
    await index.start();
    await index.idle();
    assert.deepEqual(listedOf(dir, folder, SUPPORT_SKIPPED), []);
    assert.deepEqual(listedOf(dir, folder, SUPPORT_LISTED), SUPPORT_LISTED);
    assert.deepEqual(
      listedOf(dir, folder, ['data', 'data/Film.mp4', 'data/Exports/Clip.mov']),
      ['data', 'data/Film.mp4', 'data/Exports/Clip.mov'],
    );
    // Someone's own folder called support is theirs.
    assert.ok(
      listed(dir).has(path.join(home, 'Projects/support/snippets/mine.txt')),
    );
    // What is skipped is never even read.
    assert.ok(!reads.some((one) => one.startsWith(`${folder}/support/snip`)));
    // The index is kept on this Mac, never in the folder.
    assert.ok(!dir.startsWith(`${folder}/`));
    assert.ok(!listed(dir).has(path.join(folder, 'support', INDEX_FILE)));
    await index.stop();
  });

  test('data on another disk is looked in, and support’s ignore file watched', async () => {
    const home = newDir();
    tree(home, ['a.txt']);
    const folder = path.join(newDir(), 'Offlane');
    tree(folder, FOLDER);
    const { index, dir, state, watch, clock, stats } = indexer(home);
    state.offlane = folder;
    await index.start();
    await index.idle();
    assert.deepEqual(listedOf(dir, folder, ['data/Film.mp4', 'data/Exports']), [
      'data/Film.mp4',
      'data/Exports',
    ]);
    // Support isn't inside a folder looked in: nothing of it is listed.
    assert.deepEqual(listedOf(dir, folder, SUPPORT_LISTED), []);
    assert.ok(watch.watching.has(path.join(folder, 'data')));
    assert.ok(watch.watching.has(path.join(folder, 'support')));
    // Something made in data is found.
    tree(folder, ['data/New Result.png']);
    watch.replay(path.join(folder, 'data/New Result.png'));
    // And Offlane's own writes in support are dropped.
    watch.replay(path.join(folder, 'support/snippets/3f/3fnew.locked'));
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.ok(listed(dir).has(path.join(folder, 'data/New Result.png')));
    assert.deepEqual(stats, [path.join(folder, 'data/New Result.png')]);
    await index.stop();
  });

  test('Offlane’s own writes in support cause no work at all', async () => {
    const home = newDir();
    const folder = path.join(home, 'Offlane');
    tree(folder, FOLDER);
    const { index, dir, state, clock, watch, reads, stats } = indexer(home);
    state.offlane = folder;
    await index.start();
    await index.idle();
    reads.length = 0;
    stats.length = 0;
    tree(folder, [
      'support/snippets/3f/3fnew.locked',
      'support/history/2026/2026-12-14.locked',
    ]);
    watch.replay(
      path.join(folder, 'support/snippets/3f/3fnew.locked'),
      path.join(folder, 'support/snippets/3f'),
      path.join(folder, 'support/history/2026/2026-12-14.locked'),
      path.join(folder, 'support/contents.json'),
      path.join(folder, 'support/.contents.json-4f2a'),
      path.join(folder, 'support/stickers/s2.json'),
    );
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(stats, []);
    assert.deepEqual(reads, []);
    // A script put in by hand is found.
    tree(folder, ['support/scripts/new.sh']);
    watch.replay(path.join(folder, 'support/scripts/new.sh'));
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(stats, [path.join(folder, 'support/scripts/new.sh')]);
    assert.ok(listed(dir).has(path.join(folder, 'support/scripts/new.sh')));
    await index.stop();
  });

  test('10,000 things in support are never read or listed', async () => {
    const home = newDir();
    const folder = path.join(home, 'Offlane');
    tree(folder, ['data/a.txt', 'support/scripts/s.sh']);
    for (let split = 0; split < 100; split++) {
      const at = path.join(
        folder,
        'support/snippets',
        split.toString(16).padStart(2, '0'),
      );
      mkdirSync(at, { recursive: true });
      for (let one = 0; one < 100; one++) {
        writeFileSync(path.join(at, `${split}-${one}.locked`), '');
      }
    }
    const { index, dir, state, reads } = indexer(home);
    state.offlane = folder;
    await index.start();
    await index.idle();
    const all = listed(dir);
    assert.ok(all.has(path.join(folder, 'support/scripts/s.sh')));
    assert.ok(![...all].some((one) => one.includes('/support/snippets')));
    assert.ok(!reads.some((one) => one.includes('/support/snippets')));
    await index.stop();
  });

  test('chosen, moved and no longer used: only the old and new places are looked at', async () => {
    const home = newDir();
    tree(home, ['Documents/report.txt', 'Music/song.mp3']);
    const folder = path.join(home, 'Offlane');
    tree(folder, FOLDER);
    const { index, dir, state, clock, watch, reads } = indexer(home);
    await index.start();
    await index.idle();
    // Not chosen yet: it is any folder, and all in it is listed.
    assert.deepEqual(listedOf(dir, folder, SUPPORT_SKIPPED), SUPPORT_SKIPPED);
    assert.equal(metaOf(dir, META.offlane), '');

    // Chosen.
    reads.length = 0;
    state.offlane = folder;
    index.offlaneChanged();
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(listedOf(dir, folder, SUPPORT_SKIPPED), []);
    assert.deepEqual(listedOf(dir, folder, SUPPORT_LISTED), SUPPORT_LISTED);
    assert.ok(listed(dir).has(path.join(home, 'Documents/report.txt')));
    assert.ok(reads.length > 0);
    assert.ok(
      reads.every((one) => one.startsWith(folder)),
      String(reads),
    );
    assert.equal(metaOf(dir, META.offlane), folder);

    // Moved to another disk.
    const moved = path.join(newDir(), 'Offlane');
    mkdirSync(path.dirname(moved), { recursive: true });
    renameSync(folder, moved);
    reads.length = 0;
    state.offlane = moved;
    index.offlaneChanged();
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.ok(![...listed(dir)].some((one) => one.startsWith(folder)));
    assert.deepEqual(listedOf(dir, moved, ['data/Film.mp4']), [
      'data/Film.mp4',
    ]);
    assert.ok(watch.watching.has(path.join(moved, 'data')));
    assert.ok(
      reads.every((one) => one === folder || one.startsWith(moved)),
      String(reads),
    );
    assert.equal(metaOf(dir, META.offlane), moved);

    // No longer used: what was listed of it, away from the folders looked
    // in, is forgotten, and nothing at all is read.
    reads.length = 0;
    state.offlane = null;
    index.offlaneChanged();
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.ok(![...listed(dir)].some((one) => one.startsWith(moved)));
    assert.ok(!watch.watching.has(path.join(moved, 'data')));
    assert.deepEqual(reads, []);
    assert.equal(metaOf(dir, META.offlane), '');
    assert.ok(listed(dir).has(path.join(home, 'Music/song.mp3')));
    await index.stop();
  });

  test('no longer used inside the home folder, its support is any folder again', async () => {
    const home = newDir();
    const folder = path.join(home, 'Offlane');
    tree(folder, FOLDER);
    const { index, dir, state, clock } = indexer(home);
    state.offlane = folder;
    await index.start();
    await index.idle();
    state.offlane = null;
    index.offlaneChanged();
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(listedOf(dir, folder, SUPPORT_SKIPPED), SUPPORT_SKIPPED);
    await index.stop();
  });

  test('a change made while it was off, or not yet written, is put right as it starts', async () => {
    const home = newDir();
    tree(home, ['Documents/report.txt']);
    const folder = path.join(home, 'Offlane');
    tree(folder, FOLDER);
    const { events, streams } = fakeEvents();
    const { index, dir, state, clock, reads } = indexer(home, { events });
    await index.start();
    await index.idle();
    assert.deepEqual(listedOf(dir, folder, SUPPORT_SKIPPED), SUPPORT_SKIPPED);

    // Chosen, and stopped before what that changes is written.
    state.offlane = folder;
    index.offlaneChanged();
    await index.stop();
    assert.equal(metaOf(dir, META.offlane), '');

    // Started again: it carries on from macOS's changes, and looks
    // through the folder alone.
    reads.length = 0;
    await index.start();
    assert.equal(streams.length, 1);
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(listedOf(dir, folder, SUPPORT_SKIPPED), []);
    assert.ok(reads.length > 0);
    assert.ok(
      reads.every((one) => one.startsWith(folder)),
      String(reads),
    );
    assert.equal(metaOf(dir, META.offlane), folder);
    await index.stop();

    // Started once more, nothing is left to do.
    reads.length = 0;
    await index.start();
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.deepEqual(reads, []);
    await index.stop();
  });

  test('data on another disk joins macOS’s mark once looked through', async () => {
    const home = newDir();
    const folder = path.join(newDir(), 'Offlane');
    tree(folder, FOLDER);
    const { events, streams } = fakeEvents();
    const { index, dir, state, clock, reads } = indexer(home, { events });
    await index.start();
    await index.idle();
    state.offlane = folder;
    index.offlaneChanged();
    // Watched afresh, with data and support's ignore file.
    assert.deepEqual(streams.at(-1)?.folders, [
      home,
      path.join(folder, 'data'),
      path.join(folder, 'support'),
    ]);
    clock.advance(SETTLE_MS);
    await index.idle();
    const mark = JSON.parse(metaOf(dir, META.events) ?? 'null');
    assert.ok(mark && Object.hasOwn(mark.volumes, path.join(folder, 'data')));
    await index.stop();
    // So the next start carries on, rather than looking through it all.
    reads.length = 0;
    await index.start();
    await index.idle();
    assert.deepEqual(reads, []);
    await index.stop();
  });

  test('support’s ignore file and the home folder’s both leave things out', async () => {
    const home = newDir();
    tree(home, ['Documents/report.txt', 'Music/song.mp3', 'Desktop/note.txt']);
    const folder = path.join(home, 'Offlane');
    tree(folder, FOLDER);
    writeFileSync(path.join(home, '.offlaneignore'), 'Music/\n');
    writeFileSync(path.join(folder, 'support/ignore'), 'Documents/\n');
    const state = { offlane: folder as string | null };
    const ignore = new IgnoreFile(home, null, {
      folderFile: () => searchedFolder(state.offlane)?.ignore ?? null,
      waitForFolder: true,
    });
    const made = indexer(home, { keeps: () => ignore.keeps() });
    made.state.offlane = folder;
    const { index, dir, clock, watch } = made;
    await index.start();
    await index.idle();
    const has = (relative: string) =>
      listed(dir).has(path.join(home, relative));
    assert.equal(has('Documents/report.txt'), false);
    assert.equal(has('Music/song.mp3'), false);
    assert.equal(has('Desktop/note.txt'), true);
    // Changed by hand: heard of, though support is otherwise skipped.
    writeFileSync(path.join(folder, 'support/ignore'), 'Desktop/\n');
    watch.replay(path.join(folder, 'support/ignore'));
    clock.advance(SETTLE_MS);
    await index.idle();
    assert.equal(has('Documents/report.txt'), true);
    assert.equal(has('Desktop/note.txt'), false);
    await index.stop();
  });
});

describe('the Offlane folder’s ignore file', () => {
  test('a link in its place is refused, and so is a folder', async () => {
    const home = newDir();
    const folder = path.join(home, 'Offlane');
    tree(folder, ['support/']);
    const elsewhere = path.join(newDir(), 'rules');
    writeFileSync(elsewhere, 'Documents/\n');
    symlinkSync(elsewhere, path.join(folder, 'support/ignore'));
    const ignore = new IgnoreFile(home, null, {
      folderFile: () => path.join(folder, 'support/ignore'),
      waitForFolder: true,
    });
    assert.deepEqual(await ignore.rules(), []);
    rmSync(path.join(folder, 'support/ignore'));
    mkdirSync(path.join(folder, 'support/ignore'));
    assert.deepEqual(await ignore.rules(), []);
  });

  test('the core never waits for it: what was read last is used', async () => {
    const home = newDir();
    const folder = path.join(home, 'Offlane');
    tree(folder, ['support/']);
    writeFileSync(path.join(folder, 'support/ignore'), 'Documents/\n');
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ignore = new IgnoreFile(
      home,
      async (file) => {
        if (file.endsWith('/support/ignore')) await slow;
        return file.endsWith('/support/ignore')
          ? { stamp: '1', text: async () => 'Documents/\n' }
          : null;
      },
      { folderFile: () => path.join(folder, 'support/ignore') },
    );
    const doc = { path: path.join(home, 'Documents'), folder: true };
    // The disk is slow: the answer doesn't wait for it.
    assert.equal((await ignore.keeps())(doc), true);
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await ignore.keeps())(doc), false);
  });

  test('a folder chosen while the last one’s file is still read has its own read', async () => {
    const home = newDir();
    const before = path.join(home, 'Before/support/ignore');
    const after = path.join(home, 'After/support/ignore');
    let chosen = before;
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ignore = new IgnoreFile(
      home,
      async (file) => {
        if (file === before) {
          await slow;
          return { stamp: '1', text: async () => 'Music/\n' };
        }
        return file === after
          ? { stamp: '1', text: async () => 'Documents/\n' }
          : null;
      },
      { folderFile: () => chosen, waitForFolder: true },
    );
    // The old folder's disk is slow; the person chooses another meanwhile.
    const first = ignore.rules();
    chosen = after;
    const second = ignore.rules();
    release();
    await first;
    const doc = { path: path.join(home, 'Documents'), folder: true };
    assert.equal((await second).length, 1);
    assert.equal((await ignore.keeps())(doc), false);
  });

  test('no folder chosen, it says nothing', async () => {
    const home = newDir();
    const ignore = new IgnoreFile(home, null, {
      folderFile: () => null,
      waitForFolder: true,
    });
    assert.deepEqual(await ignore.rules(), []);
  });
});

describe('the file index’s process is told of the Offlane folder', () => {
  test('as a plain path, or none', () => {
    assert.deepEqual(
      checkToIndexProcess({ type: 'offlane', folder: '/Users/me/Offlane' }),
      { type: 'offlane', folder: '/Users/me/Offlane' },
    );
    assert.deepEqual(checkToIndexProcess({ type: 'offlane', folder: null }), {
      type: 'offlane',
      folder: null,
    });
    for (const folder of [undefined, '/', 'Offlane', '/a/../b', 3, '/x\0']) {
      assert.equal(
        checkToIndexProcess({ type: 'offlane', folder }),
        null,
        String(folder),
      );
    }
    const start = {
      type: 'start',
      dir: '/d',
      home: '/Users/me',
      folders: [],
      fullDisk: false,
    };
    assert.equal(
      (checkToIndexProcess(start) as { offlane?: unknown }).offlane,
      undefined,
    );
    assert.equal(
      (
        checkToIndexProcess({ ...start, offlane: '/Users/me/Offlane' }) as {
          offlane?: unknown;
        }
      ).offlane,
      '/Users/me/Offlane',
    );
    assert.equal(checkToIndexProcess({ ...start, offlane: 'x' }), null);
  });
});

describe('file search asks the folder in use where it is', () => {
  test('none until one is used, then its path as chosen, and none once let go of', async () => {
    const inUse = new OfflaneFolderInUse();
    assert.equal(searchedFolderInUse(inUse.now()), null);

    const real = path.join(newDir(), 'Offlane');
    mkdirSync(real);
    const link = path.join(newDir(), 'Linked');
    symlinkSync(real, link);
    await inUse.use(link, async () => {});
    assert.equal(inUse.now()?.real, real);
    // The path the person chose, which the index walks, not where it leads.
    assert.deepEqual(searchedFolderInUse(inUse.now()), searchedFolder(link));

    await inUse.stopUsing();
    assert.equal(searchedFolderInUse(inUse.now()), null);
  });

  test('a folder that is no plain path is none', () => {
    assert.equal(searchedFolderInUse({ root: '/' }), null);
    assert.equal(searchedFolderInUse({ root: '/a/../b' }), null);
  });
});

describe('the duplicate finder and the Offlane folder', () => {
  test('never looks in support', async () => {
    const home = newDir();
    const copy = Buffer.alloc(200_000, 7);
    for (const where of [
      'Documents/a.bin',
      'Documents/Offlane/data/b.bin',
      'Documents/Offlane/support/scripts/c.bin',
      'Documents/Offlane/support/snippets/3f/d.bin',
    ]) {
      mkdirSync(path.dirname(path.join(home, where)), { recursive: true });
      writeFileSync(path.join(home, where), copy);
    }
    const finder = new DuplicateFinder({
      home,
      appName: 'Offlane',
      trash: async () => {},
      hashPicture: async () => null,
      leftOut: () => path.join(home, 'Documents/Offlane/support'),
    });
    await finder.scan({ places: ['Documents'], smallest: 100_000 });
    const page = finder.groups({ kind: 'same' });
    assert.equal(page.groups.length, 1);
    const labels = page.groups[0].files.map((one) => one.label).sort();
    assert.deepEqual(labels, [
      '~/Documents/Offlane/data/b.bin',
      '~/Documents/a.bin',
    ]);
  });
});
