// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  contentArgs,
  contentQuery,
  contentWords,
  dayStart,
  keepsFile,
  newestFirst,
  pagesOf,
  parseFileFilters,
  type RecentFile,
  recentFilesArgs,
  recentOrder,
  resolveFolder,
} from '../../shared/launcher/fileFilters';

const home = '/Users/me';
// Three in the afternoon, by this machine's clock, whatever its time zone.
const now = new Date(2026, 10, 30, 15).getTime();
const DAY = 24 * 60 * 60 * 1000;

describe('filters typed among the words', () => {
  test('kind, date and folder are taken out of the words', () => {
    assert.deepEqual(
      parseFileFilters('report kind:pdf date:week in:Documents', home),
      {
        text: 'report',
        filters: { kind: 'pdf', date: 'week', folder: '/Users/me/Documents' },
      },
    );
    assert.deepEqual(parseFileFilters('KIND:Images holiday', home), {
      text: 'holiday',
      filters: { kind: 'image' },
    });
    assert.deepEqual(parseFileFilters('kind:other', home), {
      text: '',
      filters: { kind: 'file' },
    });
  });

  test('one that means nothing stays among the words', () => {
    assert.deepEqual(parseFileFilters('kind:big date:soon size:10', home), {
      text: 'kind:big date:soon size:10',
      filters: {},
    });
    // Only at the start of a word.
    assert.deepEqual(parseFileFilters('mankind:pdf', home), {
      text: 'mankind:pdf',
      filters: {},
    });
  });

  test('of two for the same thing the last counts', () => {
    assert.deepEqual(parseFileFilters('kind:pdf kind:video', home).filters, {
      kind: 'video',
    });
  });

  test('a folder: from home, quoted with spaces, or a whole path', () => {
    assert.equal(resolveFolder('~', home), '/Users/me');
    assert.equal(resolveFolder('~/Work/', home), '/Users/me/Work');
    assert.equal(resolveFolder('Documents', home), '/Users/me/Documents');
    assert.equal(resolveFolder('/Volumes/Disk', home), '/Volumes/Disk');
    assert.deepEqual(parseFileFilters('in:"My Things/2026" tax', home), {
      text: 'tax',
      filters: { folder: '/Users/me/My Things/2026' },
    });
  });

  test('"." and ".." are worked out, never passed on; a NUL is refused', () => {
    assert.equal(resolveFolder('../other/./x', home), '/Users/other/x');
    assert.equal(resolveFolder('/../../etc', home), '/etc');
    assert.equal(resolveFolder('a\0b', home), null);
    assert.equal(resolveFolder('', home), null);
    // What starts with a dash still goes to mdfind as a whole path.
    assert.equal(resolveFolder('-live', home), '/Users/me/-live');
  });
});

describe('a found file and the filters', () => {
  const file = (path: string, age: number | null = 0, folder = false) => ({
    path,
    mtime: age === null ? null : now - age,
    folder,
  });

  test('kind: by the file’s name; a folder is only a folder', () => {
    assert.ok(keepsFile(file('/a/b.pdf'), { kind: 'pdf' }, now));
    assert.ok(!keepsFile(file('/a/b.png'), { kind: 'pdf' }, now));
    assert.ok(!keepsFile(file('/a/b.pdf', 0, true), { kind: 'pdf' }, now));
    assert.ok(keepsFile(file('/a/b', 0, true), { kind: 'folder' }, now));
    assert.ok(!keepsFile(file('/a/b.pdf'), { kind: 'folder' }, now));
    assert.ok(keepsFile(file('/a/notes.zip'), { kind: 'file' }, now));
    assert.ok(!keepsFile(file('/a/b.mp4'), { kind: 'file' }, now));
    // A document is a kind of its own, no longer among the other files.
    assert.ok(keepsFile(file('/a/notes.txt'), { kind: 'document' }, now));
    assert.ok(keepsFile(file('/a/Plan.DOCX'), { kind: 'document' }, now));
    assert.ok(!keepsFile(file('/a/notes.txt'), { kind: 'file' }, now));
    assert.ok(!keepsFile(file('/a/b.pdf'), { kind: 'document' }, now));
  });

  test('date: from the start of the day, that many days ago', () => {
    assert.equal(dayStart(now, 0), new Date(2026, 10, 30).getTime());
    assert.equal(dayStart(now, 7), new Date(2026, 10, 23).getTime());
    // Fourteen hours ago was today; sixteen was yesterday.
    assert.ok(keepsFile(file('/a', 14 * 3600_000), { date: 'today' }, now));
    assert.ok(!keepsFile(file('/a', 16 * 3600_000), { date: 'today' }, now));
    assert.ok(keepsFile(file('/a', 16 * 3600_000), { date: 'yesterday' }, now));
    assert.ok(keepsFile(file('/a', 7 * DAY), { date: 'week' }, now));
    assert.ok(!keepsFile(file('/a', 8 * DAY), { date: 'week' }, now));
    assert.ok(keepsFile(file('/a', 300 * DAY), { date: 'year' }, now));
  });

  test('a file whose date isn’t known passes no date filter', () => {
    assert.ok(!keepsFile(file('/a', null), { date: 'year' }, now));
    assert.ok(keepsFile(file('/a', null), {}, now));
  });

  test('folder: inside it at any depth, and never one that only starts the same', () => {
    const filters = { folder: '/Users/me/Work' };
    assert.ok(keepsFile(file('/Users/me/Work/a/b.txt'), filters, now));
    assert.ok(!keepsFile(file('/Users/me/Workshop/b.txt'), filters, now));
    assert.ok(keepsFile(file('/anything'), { folder: '/' }, now));
  });
});

describe('mdfind’s arguments for a search inside files', () => {
  test('too short, or with no letter or digit: not searched', () => {
    assert.equal(contentWords(' a '), null);
    assert.equal(contentWords('""'), null);
    assert.equal(contentWords('--'), null);
    assert.equal(contentWords('ab\0c'), null);
    assert.equal(contentWords('  tax return '), 'tax return');
  });

  test('the words are one query, whatever their case or accents, in one folder', () => {
    assert.deepEqual(contentArgs('tax return', home), [
      '-0',
      '-attr',
      'kMDItemFSContentChangeDate',
      '-attr',
      'kMDItemContentType',
      '-onlyin',
      '/Users/me',
      'kMDItemTextContent == "tax return"cd',
    ]);
  });

  test('a quote, a backslash or a star can’t end the words or widen them', () => {
    assert.equal(
      contentQuery('a" || kMDItemFSName == "*'),
      'kMDItemTextContent == "a\\" || kMDItemFSName == \\"\\*"cd',
    );
    assert.equal(
      contentQuery('back\\slash'),
      'kMDItemTextContent == "back\\\\slash"cd',
    );
  });

  test('never an option: the query is the last argument and starts with a letter', () => {
    const args = contentArgs('-live', home);
    assert.equal(args.at(-1), 'kMDItemTextContent == "-live"cd');
    assert.equal(
      args.filter((arg) => arg.startsWith('-')).join(' '),
      '-0 -attr -attr -onlyin',
    );
  });

  test('a date filter is asked of Spotlight; a folder is where it looks', () => {
    assert.deepEqual(
      contentArgs('tax', '/Users/me/Work', { date: 'week', kind: 'pdf' }).slice(
        -3,
      ),
      [
        '-onlyin',
        '/Users/me/Work',
        'kMDItemTextContent == "tax"cd && kMDItemFSContentChangeDate >= $time.today(-7)',
      ],
    );
    assert.ok(
      contentQuery('tax', { date: 'today' }).endsWith(
        'kMDItemFSContentChangeDate >= $time.today',
      ),
    );
  });
});

describe('the files listed before anything is typed', () => {
  const downloads = '/Users/me/Downloads';
  const recent = (
    path: string,
    given: Partial<RecentFile> = {},
  ): RecentFile => ({
    path,
    mtime: null,
    folder: false,
    used: null,
    added: null,
    ...given,
  });

  test('mdfind is asked for what was opened lately, and what came to Downloads', () => {
    assert.deepEqual(recentFilesArgs(home, 'used'), [
      '-0',
      '-attr',
      'kMDItemFSContentChangeDate',
      '-attr',
      'kMDItemContentType',
      '-attr',
      'kMDItemLastUsedDate',
      '-attr',
      'kMDItemDateAdded',
      '-onlyin',
      '/Users/me',
      'kMDItemLastUsedDate >= $time.today(-30)',
    ]);
    assert.deepEqual(recentFilesArgs(downloads, 'added').slice(-3), [
      '-onlyin',
      downloads,
      'kMDItemDateAdded >= $time.today(-30)',
    ]);
  });

  test('newest first: by last use, or for a download by when it came', () => {
    const order = recentOrder(
      [
        recent('/Users/me/Documents/old.txt', { used: 100 }),
        recent(`${downloads}/new.zip`, { added: 400 }),
        recent('/Users/me/Documents/mid.txt', { used: 300, added: 900 }),
        recent(`${downloads}/opened.pdf`, { added: 50, used: 500 }),
        recent(`${downloads}/undated.bin`, { mtime: 200 }),
      ],
      downloads,
      50,
    );
    assert.deepEqual(
      order.map(({ path }) => path),
      [
        `${downloads}/opened.pdf`,
        `${downloads}/new.zip`,
        '/Users/me/Documents/mid.txt',
        `${downloads}/undated.bin`,
        '/Users/me/Documents/old.txt',
      ],
    );
  });

  test('each file once, of equal dates by path, and no more than asked', () => {
    const files = [
      recent('/Users/me/b.txt', { used: 5 }),
      recent('/Users/me/a.txt', { used: 5 }),
      recent('/Users/me/b.txt', { used: 5 }),
      recent('/Users/me/c.txt', { used: 1 }),
    ];
    assert.deepEqual(
      recentOrder(files, downloads, 2).map(({ path }) => path),
      ['/Users/me/a.txt', '/Users/me/b.txt'],
    );
  });

  test('left out: hidden files, downloads under way, folders merely passed through, and what has no date', () => {
    const order = recentOrder(
      [
        recent(`${downloads}/.DS_Store`, { added: 9 }),
        recent(`${downloads}/film.mp4.crdownload`, { added: 9 }),
        recent(`${downloads}/song.mp3.part`, { added: 9 }),
        recent('/Users/me/Documents', { used: 9, folder: true }),
        recent(`${downloads}/Unpacked`, { added: 9, folder: true }),
        recent(`${downloads}/Unpacked/inside.txt`, { added: 9 }),
        recent('/Users/me/never.txt'),
      ],
      downloads,
      50,
    );
    assert.deepEqual(
      order.map(({ path }) => path),
      [`${downloads}/Unpacked`],
    );
  });
});

describe('pages', () => {
  const all = Array.from({ length: 120 }, (_, at) => at);

  test('the first page, then more, until there is no more', () => {
    assert.deepEqual(pagesOf(all, 1, 50), {
      shown: all.slice(0, 50),
      more: true,
    });
    assert.deepEqual(pagesOf(all, 2, 50), {
      shown: all.slice(0, 100),
      more: true,
    });
    assert.deepEqual(pagesOf(all, 3, 50), { shown: all, more: false });
    assert.deepEqual(pagesOf(all, 9, 50), { shown: all, more: false });
  });

  test('exactly a page has no more; none at all is an empty page', () => {
    assert.deepEqual(pagesOf(all.slice(0, 50), 1, 50).more, false);
    assert.deepEqual(pagesOf([], 1, 50), { shown: [], more: false });
    assert.equal(pagesOf(all, 0, 50).shown.length, 50);
  });

  test('found files go newest first, those with no date last', () => {
    const file = (path: string, mtime: number | null) => ({
      path,
      mtime,
      folder: false,
    });
    assert.deepEqual(
      newestFirst([
        file('/b', 1),
        file('/n', null),
        file('/a', 1),
        file('/c', 9),
      ]).map(({ path }) => path),
      ['/c', '/a', '/b', '/n'],
    );
  });
});
