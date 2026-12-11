// SPDX-License-Identifier: GPL-3.0-or-later
// The folders macOS asks the person about before Offlane may read in them.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { inAskedFolder } from '../../../shared/launcher/askedFolders';

const home = '/Users/me';

describe('the folders macOS asks about', () => {
  test('Desktop, Documents, Downloads, iCloud Drive, cloud storage and other disks', () => {
    for (const file of [
      '/Users/me/Desktop',
      '/Users/me/Desktop/Tool.app',
      '/Users/me/Documents/Work/notes.txt',
      '/Users/me/Downloads/',
      '/Users/me/Downloads/Tool.app',
      '/Users/me/Library/Mobile Documents/com~apple~CloudDocs/a.pdf',
      '/Users/me/Library/CloudStorage/Dropbox/a.pdf',
      '/Volumes/Stick/Tool.app',
      '/Volumes/Share',
    ]) {
      assert.ok(inAskedFolder(file, home), file);
    }
  });

  test('the rest of the home folder and the Mac’s own folders', () => {
    for (const file of [
      '/Users/me',
      '/Users/me/Applications/Mine.app',
      '/Users/me/Library/Application Support/Offlane',
      '/Users/me/DesktopPictures/a.png',
      '/Users/me/Projects/Downloads/a.txt',
      '/Users/other/Downloads/a.txt',
      '/Applications/Safari.app',
      '/Volumes',
      '/System/Applications/Notes.app',
    ]) {
      assert.ok(!inAskedFolder(file, home), file);
    }
  });

  test('case, dots and repeated slashes don’t hide one', () => {
    for (const file of [
      '/Users/me/downloads/Tool.app',
      '/users/ME/DESKTOP',
      '/Users/me/Applications/../Downloads/Tool.app',
      '/Users/me/./Documents//a.txt',
      '//Volumes/Stick',
      '/Users/me/Downloads/../../me/Desktop/a',
    ]) {
      assert.ok(inAskedFolder(file, home), file);
    }
    assert.ok(inAskedFolder('/Users/me/Desktop', '/Users/me/'));
    assert.ok(
      !inAskedFolder('/Users/me/Downloads/../Applications/A.app', home),
    );
  });

  test('a path that can’t be placed counts as one', () => {
    assert.ok(inAskedFolder('Downloads/Tool.app', home));
    assert.ok(inAskedFolder('', home));
    assert.ok(inAskedFolder('/Applications/Safari.app', 'me'));
  });
});
