// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  addIndexFolder,
  belongsInIndex,
  changesToLook,
  ACCESS_LOST_NOTE,
  CAPPED_NOTE,
  cleanFolder,
  DELETED_LINE,
  type FileIndexStatus,
  filesNote,
  indexRoots,
  isPackage,
  leftOutOfHome,
  listingNote,
  lookLine,
  lookPlan,
  LOW_DISK_BYTES,
  MAX_INDEX_FOLDERS,
  NO_INDEX_NOTE,
  NOTHING_YET,
  planFolder,
  readLookState,
  RESUME_DISK_BYTES,
  rootOf,
  STATUS_EVERY_MS,
  STATUS_WATCHING_EVERY_MS,
  statusTelling,
  waitsForDisk,
} from '../../shared/launcher/fileIndex';

const home = '/Users/me';
const GB = 1024 ** 3;

describe('what the file index looks into', () => {
  test('node_modules, .git, the Trash and Library caches are never listed', () => {
    assert.equal(planFolder('node_modules', 'site'), 'skip');
    assert.equal(planFolder('.git', 'site'), 'skip');
    assert.equal(planFolder('.Trash', 'me'), 'skip');
    assert.equal(planFolder('Caches', 'Library'), 'skip');
    // An app's container has a Library of its own.
    assert.ok(
      !belongsInIndex(
        `${home}/Library/Containers/com.example/Data/Library/Caches/x.db`,
        home,
      ),
    );
    // A folder called Caches anywhere else is the person's own.
    assert.equal(planFolder('Caches', 'Photos'), 'enter');
  });

  test('a package or a hidden folder is listed, but nothing inside it', () => {
    assert.equal(planFolder('Mail.app', 'Applications'), 'list');
    assert.equal(planFolder('Holiday.photoslibrary', 'Pictures'), 'list');
    assert.equal(planFolder('Plan.PAGES', 'Documents'), 'list');
    assert.equal(planFolder('.config', 'me'), 'list');
    assert.equal(planFolder('Projects', 'me'), 'enter');
    assert.ok(belongsInIndex(`${home}/Pictures/Holiday.photoslibrary`, home));
    assert.ok(
      !belongsInIndex(
        `${home}/Pictures/Holiday.photoslibrary/database/Photos.sqlite`,
        home,
      ),
    );
    assert.ok(belongsInIndex(`${home}/.zshrc`, home));
    assert.ok(!belongsInIndex(`${home}/.config/tool/settings.json`, home));
  });

  test('the Music and TV apps’ libraries are listed, but never looked into', () => {
    assert.equal(planFolder('Music', 'Music'), 'list');
    assert.equal(planFolder('iTunes', 'Music'), 'list');
    assert.equal(planFolder('TV', 'Movies'), 'list');
    assert.equal(planFolder('Music Library.musiclibrary', 'Music'), 'list');
    assert.equal(planFolder('TV Library.tvlibrary', 'TV'), 'list');
    // The person's own Music and Movies folders are looked into.
    assert.equal(planFolder('Music', 'me'), 'enter');
    assert.equal(planFolder('Movies', 'me'), 'enter');
    assert.equal(planFolder('Mixes', 'Music'), 'enter');
    assert.equal(planFolder('TV', 'Projects'), 'enter');
    assert.ok(belongsInIndex(`${home}/Music/Music`, home));
    assert.ok(belongsInIndex(`${home}/Music/Mixes/Summer.mp3`, home));
    for (const inside of [
      'Music/Music/Music Library.musiclibrary',
      'Music/Music/Media.localized/Music/Song.m4a',
      'Music/iTunes/iTunes Library.itl',
      'Movies/TV/Media.localized/Movies/Film.m4v',
    ]) {
      assert.ok(!belongsInIndex(`${home}/${inside}`, home), inside);
    }
  });

  test('with Full Disk Access, the Music and TV apps’ libraries are looked into', () => {
    assert.equal(planFolder('Music', 'Music', true), 'enter');
    assert.equal(planFolder('iTunes', 'Music', true), 'enter');
    assert.equal(planFolder('TV', 'Movies', true), 'enter');
    // What is never looked into stays so, whatever the access.
    assert.equal(
      planFolder('Music Library.musiclibrary', 'Music', true),
      'list',
    );
    assert.equal(planFolder('TV Library.tvlibrary', 'TV', true), 'list');
    assert.equal(planFolder('.cache', 'Music', true), 'list');
    assert.equal(planFolder('node_modules', 'Music', true), 'skip');
    assert.equal(planFolder('Caches', 'Library', true), 'skip');
    for (const inside of [
      'Music/Music/Media.localized/Music/Song.m4a',
      'Music/iTunes/iTunes Library.itl',
      'Movies/TV/Media.localized/Movies/Film.m4v',
    ]) {
      assert.ok(belongsInIndex(`${home}/${inside}`, home, true), inside);
      assert.ok(!belongsInIndex(`${home}/${inside}`, home, false), inside);
    }
    assert.ok(
      !belongsInIndex(
        `${home}/Music/Music/Music Library.musiclibrary/Library.musicdb`,
        home,
        true,
      ),
    );
  });

  test('a name is a package only by its extension', () => {
    assert.ok(isPackage('Notes.rtfd'));
    assert.ok(!isPackage('.app'));
    assert.ok(!isPackage('app'));
    assert.ok(!isPackage('notes.txt'));
  });

  test('a path is in the index only inside a folder looked in', () => {
    assert.ok(belongsInIndex(`${home}/Documents/Plan.txt`, home));
    assert.ok(belongsInIndex(home, home));
    assert.ok(!belongsInIndex('/Users/meet/Plan.txt', home));
    assert.ok(!belongsInIndex(`${home}/site/node_modules/x/index.js`, home));
    assert.ok(!belongsInIndex(`${home}/site/node_modules`, home));
    assert.ok(
      belongsInIndex('/Volumes/Archive/2019/a.pdf', '/Volumes/Archive'),
    );
  });

  test('the folder looked in that holds a path is the nearest', () => {
    const roots = [home, '/Volumes/Archive'];
    assert.equal(rootOf(`${home}/a.txt`, roots), home);
    assert.equal(rootOf('/Volumes/Archive/a.txt', roots), '/Volumes/Archive');
    assert.equal(rootOf('/Volumes/Other/a.txt', roots), null);
    assert.equal(rootOf('/Users/meet/a.txt', roots), null);
  });
});

describe('the folders looked in', () => {
  test('home first, then those added, each once', () => {
    assert.deepEqual(indexRoots(home, []), [home]);
    assert.deepEqual(
      indexRoots(home, ['/Volumes/Archive', '/Volumes/Archive/', '/opt/work']),
      [home, '/Volumes/Archive', '/opt/work'],
    );
  });

  test('one inside another is looked in already; the whole disk never is', () => {
    assert.deepEqual(indexRoots(home, [`${home}/Documents`, '/']), [home]);
    // One that holds a folder already listed takes its place.
    assert.deepEqual(
      indexRoots(home, ['/Volumes/Archive/2019', '/Volumes/Archive']),
      [home, '/Volumes/Archive'],
    );
  });

  test('a folder is kept only as a clean absolute path', () => {
    assert.equal(cleanFolder('/Volumes/Archive/'), '/Volumes/Archive');
    assert.equal(cleanFolder('/'), '/');
    assert.equal(cleanFolder('Archive'), null);
    assert.equal(cleanFolder('/a/../b'), null);
    assert.equal(cleanFolder('/a/./b'), null);
    assert.equal(cleanFolder('/a//b'), null);
    assert.equal(cleanFolder('/a\0b'), null);
    assert.equal(cleanFolder(`/${'x'.repeat(1024)}`), null);
    assert.equal(cleanFolder(7), null);
  });
});

describe('adding a folder', () => {
  test('one chosen is added once, as a clean path', () => {
    assert.deepEqual(addIndexFolder([], '/Volumes/Archive/'), [
      '/Volumes/Archive',
    ]);
    assert.deepEqual(addIndexFolder(['/Volumes/Archive'], '/Volumes/Archive'), [
      '/Volumes/Archive',
    ]);
  });

  test('nothing chosen, or a path that isn’t one, changes nothing', () => {
    assert.deepEqual(addIndexFolder(['/a'], null), ['/a']);
    assert.deepEqual(addIndexFolder(['/a'], 'relative'), ['/a']);
    assert.deepEqual(addIndexFolder(['/a'], '/a/../b'), ['/a']);
  });

  test('the whole disk, or one too many, is refused with why', () => {
    assert.throws(() => addIndexFolder([], '/'), {
      message: 'The whole disk can’t be indexed',
    });
    const full = Array.from(
      { length: MAX_INDEX_FOLDERS },
      (_, at) => `/Volumes/D${at}`,
    );
    assert.throws(() => addIndexFolder(full, '/Volumes/More'), {
      message: `There can be ${MAX_INDEX_FOLDERS} folders at most`,
    });
    // One there already is no more.
    assert.deepEqual(addIndexFolder(full, '/Volumes/D0'), full);
  });
});

describe('waiting for disk space', () => {
  test('it stops below 5 GB free', () => {
    assert.equal(LOW_DISK_BYTES, 5 * GB);
    assert.equal(waitsForDisk(4.9 * GB, false), true);
    assert.equal(waitsForDisk(5 * GB, false), false);
    assert.equal(waitsForDisk(50 * GB, false), false);
  });

  test('and goes on only with a little more, so it doesn’t stop and start', () => {
    assert.equal(waitsForDisk(5.5 * GB, true), true);
    assert.equal(waitsForDisk(RESUME_DISK_BYTES, true), false);
  });

  test('a free space that can’t be read changes nothing', () => {
    assert.equal(waitsForDisk(null, true), true);
    assert.equal(waitsForDisk(null, false), false);
    assert.equal(waitsForDisk(Number.NaN, false), false);
  });
});

describe('changes heard of', () => {
  test('each path once, in the order heard', () => {
    assert.deepEqual(changesToLook(['/a', '/b', '/a']), {
      paths: ['/a', '/b'],
    });
  });

  test('too many, and everything is looked at again', () => {
    const many = Array.from({ length: 11 }, (_, at) => `/f${at}`);
    assert.deepEqual(changesToLook(many, 10), { everything: true });
    assert.deepEqual(changesToLook(many.slice(0, 10), 10), {
      paths: many.slice(0, 10),
    });
  });
});

describe('the home folder’s Library', () => {
  test('is left out when reached from home, but not a folder added in it', () => {
    const roots = [home, `${home}/Library/Mobile Documents/Notes`];
    assert.ok(leftOutOfHome(`${home}/Library`, home, roots));
    assert.ok(leftOutOfHome(`${home}/Library/Mail/V10/x.emlx`, home, roots));
    assert.ok(
      !leftOutOfHome(
        `${home}/Library/Mobile Documents/Notes/a.txt`,
        home,
        roots,
      ),
    );
    assert.ok(!leftOutOfHome(`${home}/Librarything.txt`, home, roots));
    assert.ok(!leftOutOfHome(`${home}/Documents/Library/a.txt`, home, roots));
  });
});

describe('what the files view says of the index', () => {
  const progress = { ...NOTHING_YET, state: 'looking' as const, files: 48210 };

  test('how far the first look is, while it runs', () => {
    assert.equal(listingNote(48210), 'Listing your files… 48,210 so far');
    assert.equal(
      filesNote({
        asked: true,
        progress: { ...progress, firstLook: true },
        accessLost: true,
        capped: true,
      }),
      'Listing your files… 48,210 so far',
    );
  });

  test('then lost access, then too many matches, then nothing', () => {
    const after = { asked: true, progress, capped: true };
    assert.equal(filesNote({ ...after, accessLost: true }), ACCESS_LOST_NOTE);
    assert.equal(filesNote({ ...after, accessLost: false }), CAPPED_NOTE);
    assert.equal(
      filesNote({ ...after, accessLost: false, capped: false }),
      undefined,
    );
  });

  test('before it is asked for, how to turn it on', () => {
    assert.equal(
      filesNote({
        asked: false,
        progress: NOTHING_YET,
        accessLost: false,
        capped: false,
      }),
      NO_INDEX_NOTE,
    );
  });
});

describe('a look carried on after a stop', () => {
  const saved = {
    generation: 1_765_450_000_000,
    done: ['/Volumes/Archive'],
    current: home,
    pending: [`${home}/Documents`, `${home}/Pictures`],
    unreadable: 2,
  };

  test('is read back only when whole and as it was written', () => {
    assert.deepEqual(readLookState(JSON.stringify(saved)), saved);
    for (const bad of [
      null,
      '',
      'not json',
      '[]',
      JSON.stringify({ ...saved, generation: -1 }),
      JSON.stringify({ ...saved, generation: 1.5 }),
      JSON.stringify({ ...saved, done: ['relative'] }),
      JSON.stringify({ ...saved, pending: ['/a/../b'] }),
      JSON.stringify({ ...saved, pending: '/a' }),
      JSON.stringify({ ...saved, current: 'x' }),
      JSON.stringify({ ...saved, unreadable: '2' }),
    ]) {
      assert.equal(readLookState(bad), null, String(bad));
    }
    assert.deepEqual(
      readLookState(JSON.stringify({ ...saved, current: null, pending: [] })),
      { ...saved, current: null, pending: [] },
    );
  });

  test('passes over what was done, and starts the folder under way from where it was', () => {
    assert.deepEqual(
      lookPlan([home, '/Volumes/Archive', '/Volumes/New'], saved),
      [
        { root: home, start: [`${home}/Documents`, `${home}/Pictures`] },
        { root: '/Volumes/New', start: ['/Volumes/New'] },
      ],
    );
    // Nothing saved: everything, whole.
    assert.deepEqual(lookPlan([home], null), [{ root: home, start: [home] }]);
    // A folder still to read that isn't inside its root is dropped.
    assert.deepEqual(lookPlan([home], { ...saved, pending: ['/elsewhere'] }), [
      { root: home, start: [home] },
    ]);
  });
});

describe('telling Settings how the index stands', () => {
  const status: FileIndexStatus = {
    state: 'ready',
    files: 10,
    bytes: 4096,
    unreadable: 0,
    folders: ['/Users/me'],
    asked: true,
    firstLook: false,
    fullDiskAccess: true,
    accessLost: false,
  };

  test('nothing changed: nothing told', () => {
    assert.equal(statusTelling(status, { ...status }), null);
  });

  test('a new state, access, message or folder is told at once', () => {
    for (const change of [
      { state: 'looking' },
      { state: 'failed', message: 'It stopped working.' },
      { asked: false },
      { fullDiskAccess: false },
      { fullDiskAccess: null },
      { accessLost: true },
      { folders: ['/Users/me', '/Volumes/Work'] },
      { folders: ['/Users/you'] },
    ] as Partial<FileIndexStatus>[]) {
      assert.equal(statusTelling(status, { ...status, ...change }), 0);
    }
  });

  test('the size, once first measured, is told at once', () => {
    const unmeasured = { ...status, bytes: 0 };
    assert.equal(statusTelling(unmeasured, { ...unmeasured, bytes: 8192 }), 0);
    assert.equal(
      statusTelling(
        { ...unmeasured, state: 'looking' },
        { ...unmeasured, state: 'looking', bytes: 8192 },
      ),
      0,
    );
    // Gone back to nothing, as when deleted, it is told with the state.
    assert.equal(
      statusTelling(status, { ...status, bytes: 0 }),
      STATUS_WATCHING_EVERY_MS,
    );
  });

  test('counts alone wait their turn: a second during a look, longer while it watches', () => {
    for (const change of [
      { files: 11 },
      { bytes: 8192 },
      { unreadable: 2 },
      { firstLook: true },
    ] as Partial<FileIndexStatus>[]) {
      assert.equal(
        statusTelling(status, { ...status, ...change }),
        STATUS_WATCHING_EVERY_MS,
      );
      for (const state of ['looking', 'converting'] as const) {
        assert.equal(
          statusTelling({ ...status, state }, { ...status, state, ...change }),
          STATUS_EVERY_MS,
        );
      }
    }
  });
});

describe('a look in the log', () => {
  const looking = { ...NOTHING_YET, state: 'looking' as const };

  test('its start, first or again', () => {
    assert.equal(
      lookLine(NOTHING_YET, { ...looking, firstLook: true }, null),
      'File index: looking (first look)',
    );
    assert.equal(
      lookLine({ ...NOTHING_YET, state: 'ready' }, looking, null),
      'File index: looking again',
    );
  });

  test('its end, with counts and how long it took', () => {
    assert.equal(
      lookLine(
        { ...looking, files: 90_000 },
        { ...NOTHING_YET, state: 'ready', files: 92_735 },
        4_612,
      ),
      'File index: looked, 92,735 listed in 4.6 s, 0 folders unreadable',
    );
    assert.equal(
      lookLine(
        looking,
        { ...NOTHING_YET, state: 'ready', unreadable: 1 },
        null,
      ),
      'File index: looked, 0 listed, 1 folder unreadable',
    );
  });

  test('stopped part way, with the count so far', () => {
    assert.equal(
      lookLine({ ...looking, files: 48_210 }, NOTHING_YET, 900),
      'File index: look stopped part way, 48,210 listed so far',
    );
  });

  test('nothing for a look going on, a failure or other changes', () => {
    assert.equal(lookLine(looking, { ...looking, files: 5 }, 10), null);
    assert.equal(
      lookLine(looking, { ...NOTHING_YET, state: 'failed' }, 10),
      null,
    );
    assert.equal(
      lookLine(NOTHING_YET, { ...NOTHING_YET, state: 'ready' }, null),
      null,
    );
  });

  test('never a path or a name', () => {
    const lines = [
      lookLine(NOTHING_YET, { ...looking, firstLook: true }, null),
      lookLine(looking, { ...NOTHING_YET, state: 'ready' }, 1),
      lookLine(looking, NOTHING_YET, 1),
      DELETED_LINE,
    ];
    for (const line of lines) assert.doesNotMatch(line ?? '', /\//);
  });
});
