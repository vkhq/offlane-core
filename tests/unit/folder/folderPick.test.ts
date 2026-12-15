// SPDX-License-Identifier: GPL-3.0-or-later
// Judging a picked folder, from facts made up for each case, so that every
// refusal is tested without system folders, other people's folders or a
// second disk. Every path here is made up and nothing is read.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  freeName,
  judgePick,
  type PickFacts,
  PICK_NOTES,
  PICK_REFUSALS,
  within,
} from '../../../shared/folder/pick';
import { macPlaces } from '../../../src/folder/place';

const HOME = '/Users/me';
const places = macPlaces(HOME, '/Users/me/dev/offlane-data');

/** An empty folder of the person's own on the home folder's disk. */
const facts = (real: string, more: Partial<PickFacts> = {}): PickFacts => ({
  real,
  kind: 'folder',
  mine: true,
  writable: true,
  diskTop: false,
  otherDisk: false,
  offlane: false,
  insideOfflane: false,
  entries: [],
  ...more,
});

const judge = (real: string, more: Partial<PickFacts> = {}) =>
  judgePick(facts(real, more), places, 'Offlane');

const refusal = (real: string, more: Partial<PickFacts> = {}) => {
  const verdict = judge(real, more);
  return verdict.use === 'refused' ? verdict.refusal : verdict.use;
};

describe('refused', () => {
  test('the home folder, and what holds it', () => {
    assert.equal(refusal('/Users/me'), 'home');
    assert.equal(refusal('/Users/me/'), 'home');
    assert.equal(refusal('/users/ME'), 'home');
    assert.equal(refusal('/Users'), 'home');
  });

  test('the top of a disk', () => {
    assert.equal(refusal('/'), 'disk-top');
    assert.equal(refusal('/Volumes'), 'disk-top');
    assert.equal(refusal('/Volumes/Work'), 'disk-top');
    assert.equal(refusal('/Users/me/Mounted', { diskTop: true }), 'disk-top');
  });

  test('the system’s folders', () => {
    for (const real of [
      '/Applications/Offlane',
      '/Library/Offlane',
      '/System/Volumes/Data/x',
      '/private/tmp/x',
      '/usr/local/x',
      '/opt',
      '/Network',
      '/Users/me/Library',
      '/Users/me/Library/Preferences/x',
      '/Users/me/.Trash/x',
      '/Users/me/Library/CloudStorage',
      '/Users/me/Library/Mobile Documents',
    ]) {
      assert.equal(refusal(real), 'system', real);
    }
  });

  test('where apps keep their own data, Offlane’s included', () => {
    assert.equal(refusal('/Users/me/dev/offlane-data'), 'app-data');
    assert.equal(refusal('/Users/me/dev/offlane-data/x'), 'app-data');
  });

  test('another person’s folder', () => {
    assert.equal(refusal('/Users/you/Offlane'), 'other-user');
    assert.equal(refusal('/Users/you'), 'other-user');
    assert.equal(refusal('/Users/me/Shared', { mine: false }), 'other-user');
    assert.equal(
      refusal('/Users/me/New', {
        kind: 'missing',
        parentIsFolder: true,
        mine: false,
      }),
      'other-user',
    );
  });

  test('a place inside another Offlane folder', () => {
    assert.equal(
      refusal('/Users/me/Offlane/data/x', { insideOfflane: true }),
      'inside-offlane',
    );
  });

  test('a hidden folder, a link, a file and nowhere', () => {
    assert.equal(refusal('/Users/me/.config/offlane'), 'hidden');
    assert.equal(refusal('/Users/me/Link', { kind: 'link' }), 'link');
    assert.equal(
      refusal('/Users/me/file.txt', { kind: 'other' }),
      'not-folder',
    );
    assert.equal(
      refusal('/Users/me/gone/Offlane', {
        kind: 'missing',
        parentIsFolder: false,
      }),
      'no-parent',
    );
    assert.equal(refusal('Offlane'), 'not-absolute');
    assert.equal(refusal('/Users/me/../me/x'), 'not-absolute');
  });

  test('a folder that can’t be written', () => {
    assert.equal(
      refusal('/Users/me/Locked', { writable: false }),
      'unwritable',
    );
    assert.equal(
      refusal('/Users/me/New', {
        kind: 'missing',
        parentIsFolder: true,
        writable: false,
      }),
      'unwritable',
    );
  });

  test('every refusal and note has words, and none holds a path', () => {
    for (const words of [
      ...Object.values(PICK_REFUSALS),
      ...Object.values(PICK_NOTES),
    ]) {
      assert.ok(words.length > 0);
      assert.doesNotMatch(words, /\//);
    }
  });
});

describe('allowed', () => {
  test('a folder still to be made, or an empty one, is made there', () => {
    assert.deepEqual(
      judge('/Users/me/Offlane', { kind: 'missing', parentIsFolder: true }),
      { use: 'make', path: '/Users/me/Offlane', notes: [] },
    );
    assert.deepEqual(judge('/Users/me/Work/Offlane'), {
      use: 'make',
      path: '/Users/me/Work/Offlane',
      notes: [],
    });
  });

  test('an Offlane folder already is opened, whatever is in it', () => {
    assert.deepEqual(
      judge('/Users/me/Old', { offlane: true, entries: ['data', 'support'] }),
      { use: 'open', path: '/Users/me/Old', notes: [] },
    );
  });

  test('a folder with things in it gets one made inside it, never taken over', () => {
    for (const entries of [['data'], ['support'], ['notes.txt']]) {
      assert.deepEqual(judge('/Users/me/Work', { entries }), {
        use: 'inside',
        path: '/Users/me/Work/Offlane',
        notes: [],
      });
    }
    const taken = judge('/Users/me/Work', { entries: ['offlane', 'x'] });
    assert.equal(
      taken.use === 'inside' && taken.path,
      '/Users/me/Work/Offlane 2',
    );
  });

  test('a folder too full of Offlane folders is refused', () => {
    const entries = [
      'Offlane',
      ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map((at) => `Offlane ${at}`),
    ];
    assert.equal(refusal('/Users/me/Work', { entries }), 'crowded');
    assert.equal(freeName(entries.slice(0, 9), 'Offlane'), 'Offlane 10');
  });

  test('in a cloud folder, with its note', () => {
    const verdict = judge(
      '/Users/me/Library/Mobile Documents/com~apple~CloudDocs/Offlane',
      { kind: 'missing', parentIsFolder: true },
    );
    assert.equal(verdict.use, 'make');
    assert.deepEqual(verdict.use === 'make' && verdict.notes, [
      'cloud',
      'asks',
    ]);
    const drive = judge('/Users/me/Library/CloudStorage/Drive-me/Offlane');
    assert.deepEqual(drive.use === 'make' && drive.notes, ['cloud']);
  });

  test('where macOS asks, and on another disk', () => {
    const documents = judge('/Users/me/Documents/Offlane');
    assert.deepEqual(documents.use === 'make' && documents.notes, ['asks']);
    const disk = judge('/Volumes/Work/Offlane', { otherDisk: true });
    assert.deepEqual(disk.use === 'make' && disk.notes, ['other-disk', 'asks']);
  });
});

test('within sets case aside and never matches a longer name', () => {
  assert.equal(within('/Users/me/Library/x', '/users/me/library'), true);
  assert.equal(within('/Users/me/Libraryx', '/Users/me/Library'), false);
  assert.equal(within('/Users', '/Users/me'), false);
  assert.equal(within('relative', '/'), false);
});
