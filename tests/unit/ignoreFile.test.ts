// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  isIgnored,
  MAX_IGNORE_RULES,
  parseIgnore,
} from '../../shared/launcher/ignoreFile';
import { IgnoreFile } from '../../src/launcher/providers/ignore';

/** Whether a file (or, ending in "/", a folder) is left out by `text`. */
const ignored = (text: string, target: string) =>
  isIgnored(parseIgnore(text), target.replace(/\/$/, ''), target.endsWith('/'));

describe('the ignore file’s lines', () => {
  test('blank lines and comments say nothing', () => {
    assert.deepEqual(parseIgnore('\n   \n# a comment\n\r\n'), []);
    assert.equal(parseIgnore('# one\nnotes.txt\n').length, 1);
  });

  test('a plain name matches at any depth, a file or a folder', () => {
    assert.ok(ignored('secret.txt', 'secret.txt'));
    assert.ok(ignored('secret.txt', 'Documents/Work/secret.txt'));
    assert.ok(ignored('Private', 'Documents/Private/'));
    assert.ok(!ignored('secret.txt', 'Documents/secret.txt.bak'));
    assert.ok(!ignored('secret.txt', 'Documents/my-secret.txt'));
  });

  test('everything inside an ignored folder is left out', () => {
    assert.ok(ignored('Private', 'Documents/Private/a/b/tax.pdf'));
    assert.ok(ignored('Private/', 'Private/tax.pdf'));
  });

  test('a line ending in a slash matches only a folder', () => {
    assert.ok(ignored('build/', 'Code/build/'));
    assert.ok(ignored('build/', 'Code/build/out.js'));
    assert.ok(!ignored('build/', 'Code/build'));
  });

  test('a slash at the start or in the middle ties it to the home folder', () => {
    assert.ok(ignored('/Desktop', 'Desktop/'));
    assert.ok(!ignored('/Desktop', 'Backups/Desktop/'));
    assert.ok(ignored('Documents/Old', 'Documents/Old/a.txt'));
    assert.ok(!ignored('Documents/Old', 'Work/Documents/Old/a.txt'));
  });

  test('* and ? stay within one name, and a set matches one character', () => {
    assert.ok(ignored('*.log', 'Code/app/debug.log'));
    assert.ok(!ignored('*.log', 'Code/app/debug.log.txt'));
    assert.ok(ignored('Documents/*.pdf', 'Documents/a.pdf'));
    assert.ok(!ignored('Documents/*.pdf', 'Documents/Old/a.pdf'));
    assert.ok(ignored('draft?.txt', 'draft1.txt'));
    assert.ok(!ignored('draft?.txt', 'draft12.txt'));
    assert.ok(ignored('scan[0-9].png', 'scan7.png'));
    assert.ok(!ignored('scan[0-9].png', 'scanA.png'));
    assert.ok(ignored('scan[!0-9].png', 'scanA.png'));
    assert.ok(!ignored('scan[!0-9].png', 'scan7.png'));
  });

  test('** crosses folders: before, between and after', () => {
    assert.ok(ignored('**/cache', 'cache/'));
    assert.ok(ignored('**/cache', 'a/b/cache/'));
    assert.ok(ignored('Code/**/dist', 'Code/dist/'));
    assert.ok(ignored('Code/**/dist', 'Code/a/b/dist/'));
    assert.ok(!ignored('Code/**/dist', 'Other/a/dist/'));
    assert.ok(ignored('Archive/**', 'Archive/2020/a.txt'));
    assert.ok(!ignored('Archive/**', 'Archive'));
  });

  test('! brings back what an earlier line left out; the last line decides', () => {
    const text = '*.pdf\n!keep.pdf\n';
    assert.ok(ignored(text, 'Documents/a.pdf'));
    assert.ok(!ignored(text, 'Documents/keep.pdf'));
    assert.ok(ignored(`${text}keep.pdf\n`, 'Documents/keep.pdf'));
  });

  test('nothing inside an ignored folder can be brought back', () => {
    const text = 'Private/\n!Private/public.txt\n';
    assert.ok(ignored(text, 'Private/public.txt'));
  });

  test('a backslash makes #, ! and a space at the end plain', () => {
    assert.ok(ignored('\\#notes', '#notes'));
    assert.ok(ignored('\\!important.txt', '!important.txt'));
    assert.ok(ignored('name\\ ', 'name '));
    assert.ok(ignored('name   ', 'name'));
    assert.ok(ignored('a\\*b', 'a*b'));
    assert.ok(!ignored('a\\*b', 'axb'));
  });

  test('what a regular expression would read as its own is plain here', () => {
    assert.ok(ignored('a.b', 'a.b'));
    assert.ok(!ignored('a.b', 'axb'));
    assert.ok(ignored('(1)+{2}|$^', '(1)+{2}|$^'));
    assert.ok(ignored('odd[name', 'odd[name'));
  });

  test('no rules, no file left out; and only the first lines are read', () => {
    assert.ok(!isIgnored([], 'anything', false));
    const long = Array.from(
      { length: MAX_IGNORE_RULES + 5 },
      (_, at) => `f${at}`,
    );
    assert.equal(parseIgnore(long.join('\n')).length, MAX_IGNORE_RULES);
  });
});

describe('the ignore file on disk', () => {
  const home = '/Users/me';
  const file = (text: string, stamp = text) => ({
    stamp,
    text: async () => text,
  });

  test('is ~/.offlaneignore, read from home; a file elsewhere from the top of the disk', async () => {
    const asked: string[] = [];
    const ignore = new IgnoreFile(home, async (filePath) => {
      asked.push(filePath);
      return file('/Documents/Private\nBackups/\n');
    });
    const keeps = await ignore.keeps();
    assert.deepEqual(asked, ['/Users/me/.offlaneignore']);
    assert.ok(
      !keeps({ path: '/Users/me/Documents/Private/a.txt', folder: false }),
    );
    assert.ok(keeps({ path: '/Users/me/Documents/a.txt', folder: false }));
    assert.ok(!keeps({ path: '/Volumes/Disk/Backups/a.txt', folder: false }));
    // Tied to home: the same words elsewhere are another folder.
    assert.ok(
      keeps({ path: '/Volumes/Disk/Documents/Private/a.txt', folder: false }),
    );
  });

  test('its rules are worked out again only when it has changed', async () => {
    let now = file('*.log', 'one');
    let read = 0;
    const ignore = new IgnoreFile(home, async () => ({
      stamp: now.stamp,
      text: async () => {
        read += 1;
        return now.text();
      },
    }));
    assert.equal((await ignore.rules()).length, 1);
    assert.equal((await ignore.rules()).length, 1);
    assert.equal(read, 1);
    now = file('*.log\n*.tmp', 'two');
    assert.equal((await ignore.rules()).length, 2);
    assert.equal(read, 2);
  });

  test('none, or one that can’t be read: every file is listed', async () => {
    const none = new IgnoreFile(home, async () => null);
    assert.ok((await none.keeps())({ path: '/Users/me/a.log', folder: false }));
    const broken = new IgnoreFile(home, async () => {
      throw new Error('EACCES');
    });
    assert.ok(
      (await broken.keeps())({ path: '/Users/me/a.log', folder: false }),
    );
  });

  test('deleted, its rules are gone at the next search', async () => {
    let there = true;
    const ignore = new IgnoreFile(home, async () =>
      there ? file('*.log') : null,
    );
    assert.ok(
      !(await ignore.keeps())({ path: '/Users/me/a.log', folder: false }),
    );
    there = false;
    assert.ok(
      (await ignore.keeps())({ path: '/Users/me/a.log', folder: false }),
    );
  });
});
