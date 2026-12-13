// SPDX-License-Identifier: GPL-3.0-or-later
// The Notes Folder's rules apart from the disk: the pattern, the line a
// note becomes, the folders that may be chosen and the choice read back.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  cleanNoteText,
  DEFAULT_NOTE_PATTERN,
  noteEntry,
  noteName,
  notesFolderProblem,
  patternProblem,
  readNotesChoice,
} from '../../../shared/notes/notes';

const day = { year: 2026, month: 12, day: 3 };

describe('the pattern', () => {
  test('names the day’s note, with .md', () => {
    assert.equal(noteName(DEFAULT_NOTE_PATTERN, day), '2026-12-03.md');
    assert.equal(noteName('DD.MM.YY', day), '03.12.26.md');
    assert.equal(noteName('Journal YYYY_MM', day), 'Journal 2026_12.md');
    assert.equal(noteName('Inbox', day), 'Inbox.md');
    assert.equal(noteName('YYYYY', { ...day, year: 987 }), '0987Y.md');
  });

  test('takes letters of any language', () => {
    assert.equal(patternProblem('Tagebuch YYYY-MM-DD'), null);
    assert.equal(patternProblem('日記 YYYY'), null);
  });

  test('refuses anything that could leave the folder or hide', () => {
    for (const bad of [
      '',
      '   ',
      '../YYYY',
      'a/b',
      'a\\b',
      '.hidden',
      'x'.repeat(65),
      'YYYY\u202Egm.exe',
      'YYYY\nMM',
      ' YYYY',
      'YYYY ',
      'a:b',
      42,
      null,
    ]) {
      assert.notEqual(patternProblem(bad), null, JSON.stringify(bad));
    }
  });
});

describe('a line', () => {
  test('one line is one timed list item', () => {
    assert.equal(
      noteEntry('Call the printer', { hour: 9, minute: 5 }, null),
      '- 09:05 Call the printer\n',
    );
  });

  test('starts on a line of its own', () => {
    const time = { hour: 14, minute: 30 };
    assert.equal(noteEntry('x', time, '\n'), '- 14:30 x\n');
    assert.equal(noteEntry('x', time, 'd'), '\n- 14:30 x\n');
  });

  test('later lines stay part of it, blank ones too', () => {
    assert.equal(
      noteEntry('Notes\n\nfirst\nsecond', { hour: 8, minute: 0 }, null),
      '- 08:00 Notes\n\n  first\n  second\n',
    );
  });

  test('text is cleaned of unseen characters and its ends', () => {
    assert.equal(
      cleanNoteText('\r\n\n  a\u200Bb\u202E\r\n\tc  \r\n\n'),
      '  ab\n    c',
    );
    assert.equal(cleanNoteText('\u0000\u200B \n'), '');
  });
});

describe('the folder', () => {
  const home = '/Users/sam';

  test('inside the home folder, synced folders, or a disk', () => {
    for (const good of [
      '/Users/sam/Notes',
      '/Users/sam/Documents/Vault/Daily',
      '/Users/sam/Library/Mobile Documents/com~apple~CloudDocs/Notes',
      '/Users/sam/Library/CloudStorage/Dropbox/Notes',
      '/Volumes/Work/Notes',
    ]) {
      assert.equal(notesFolderProblem(good, home), null, good);
    }
  });

  test('not the home folder, hidden ones, Library or elsewhere', () => {
    for (const bad of [
      '/Users/sam',
      '/Users/sam/.ssh',
      '/Users/sam/Notes/.git',
      '/Users/sam/Library',
      '/Users/sam/Library/Preferences',
      '/Users/sam/Notes/../.ssh',
      '/Users/sam/Notes/',
      'Users/sam/Notes',
      '/Users/samuel',
      '/Users/other/Notes',
      '/etc',
      '/Volumes',
      '/Users/sam/No\u0000tes',
    ]) {
      assert.notEqual(notesFolderProblem(bad, home), null, bad);
    }
  });

  test('a choice read back only whole, else off', () => {
    const kept = {
      v: 1,
      folder: '/Users/sam/Notes',
      real: '/Users/sam/Notes',
      pattern: 'YYYY-MM-DD',
    };
    assert.deepEqual(readNotesChoice(kept), {
      folder: kept.folder,
      real: kept.real,
      pattern: kept.pattern,
    });
    for (const bad of [
      null,
      [],
      'x',
      { ...kept, v: 2 },
      { ...kept, folder: 'Notes' },
      { ...kept, real: '/a/../b' },
      { ...kept, pattern: '../x' },
    ]) {
      assert.equal(readNotesChoice(bad), null, JSON.stringify(bad));
    }
  });
});
