// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  addIndexFolder,
  belongsInIndex,
  changesToLook,
  cleanFolder,
  hasShortWords,
  indexQuery,
  indexRoots,
  isPackage,
  LOW_DISK_BYTES,
  MAX_INDEX_FOLDERS,
  planFolder,
  RESUME_DISK_BYTES,
  rootOf,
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

describe('what is typed, as the index is asked', () => {
  test('each word quoted, all of them needed', () => {
    assert.deepEqual(indexQuery('tax 2024'), {
      match: '"tax" AND "2024"',
      narrow: [],
    });
  });

  test('nothing typed is taken for FTS5’s own syntax', () => {
    assert.deepEqual(indexQuery('a"bc OR NEAR(x*'), {
      match: '"a""bc" AND "NEAR(x*"',
      narrow: ['or'],
    });
  });

  test('a word too short only narrows what a longer one found', () => {
    assert.deepEqual(indexQuery('q3 report'), {
      match: '"report"',
      narrow: ['q3'],
    });
    assert.equal(indexQuery('q3'), null);
    assert.equal(indexQuery('  '), null);
    assert.ok(hasShortWords('/Users/me/Q3/report.pdf', ['q3']));
    assert.ok(!hasShortWords('/Users/me/Q4/report.pdf', ['q3']));
  });

  test('a decomposed name matches what is typed composed', () => {
    const typed = indexQuery('café');
    assert.equal(typed?.match, '"café"');
    assert.equal(indexQuery('café')?.match, typed?.match);
  });
});
