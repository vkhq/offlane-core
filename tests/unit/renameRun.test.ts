import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { RenameFile } from '../../shared/rename/modes';
import { checkRenames, utf8Length } from '../../shared/rename/problems';
import {
  heldToShown,
  inputsProblem,
  renamedTitle,
  shownFiles,
  tempName,
  undoWords,
  waitingReason,
} from '../../shared/rename/run';
import { checkListShown } from '../../shared/tools';

const file = (id: number, name: string): RenameFile => ({
  id: String(id),
  folder: 'f',
  name,
});

describe('holding a rename to what the list showed', () => {
  const files = [file(0, 'a.txt'), file(1, 'b.txt'), file(2, 'c.txt')];

  test('the same as shown: those renames, by input', () => {
    const rows = checkRenames(files, ['x.txt', 'b.txt', 'z.txt']);
    const held = heldToShown(rows, [
      { stamp: 's0', name: 'x.txt' },
      { stamp: 's1', name: null },
      { stamp: 's2', name: 'z.txt' },
    ]);
    assert.deepEqual(held, {
      renames: [
        { index: 0, to: 'x.txt' },
        { index: 2, to: 'z.txt' },
      ],
    });
  });

  test('a row in another order is matched by its file, not its place', () => {
    const rows = checkRenames([files[2], files[0]], ['z.txt', 'x.txt']);
    const held = heldToShown(rows, [
      { stamp: '', name: 'x.txt' },
      { stamp: '', name: null },
      { stamp: '', name: 'z.txt' },
    ]);
    assert.ok('renames' in held);
    assert.deepEqual(
      held.renames.map(({ index }) => index),
      [0, 2],
    );
  });

  test('a name taken since: nothing, with the file, the name and why', () => {
    const rows = checkRenames(
      files,
      ['x.txt', 'b.txt', 'c.txt'],
      new Map([['f', ['a.txt', 'b.txt', 'c.txt', 'x.txt']]]),
    );
    const held = heldToShown(rows, [
      { stamp: '', name: 'x.txt' },
      { stamp: '', name: null },
      { stamp: '', name: null },
    ]);
    assert.deepEqual(held, {
      problem:
        'a.txt can’t become x.txt: a file with this name is already there. Nothing was renamed.',
    });
  });

  test('a file changed since: nothing, said', () => {
    const rows = checkRenames([{ ...files[0], gone: true }], ['x.txt']);
    const held = heldToShown(rows, [{ stamp: '', name: 'x.txt' }]);
    assert.ok('problem' in held);
    assert.match(held.problem, /moved or changed since it was added/);
  });

  test('another name, or a row that would now change: nothing', () => {
    for (const shown of [
      [{ stamp: '', name: 'y.txt' }],
      [{ stamp: '', name: null }],
    ]) {
      const held = heldToShown(checkRenames([files[0]], ['x.txt']), shown);
      assert.ok('problem' in held);
      assert.match(held.problem, /changed after they were shown/);
    }
  });

  test('nothing to rename is refused', () => {
    const held = heldToShown(checkRenames([files[0]], ['a.txt']), [
      { stamp: '', name: null },
    ]);
    assert.deepEqual(held, { problem: 'Nothing would be renamed.' });
  });
});

describe('files that can’t be renamed together', () => {
  test('one given twice', () => {
    assert.equal(
      inputsProblem(['/a/x.txt', '/a/x.txt'], [0]),
      'x.txt is in the list twice.',
    );
  });

  test('one inside a folder renamed too, but not one beside it', () => {
    assert.match(
      inputsProblem(['/a/Photos', '/a/Photos/x.jpg'], [0]) ?? '',
      /x\.jpg is inside Photos/,
    );
    assert.equal(inputsProblem(['/a/Photos', '/a/Photos 2/x.jpg'], [0]), null);
    // The folder kept its name: its files' paths don't change.
    assert.equal(inputsProblem(['/a/Photos', '/a/Photos/x.jpg'], [1]), null);
  });
});

describe('temporary names', () => {
  test('keep the old name, marked, and differ from file to file', () => {
    assert.equal(
      tempName('IMG_1.HEIC', 'ab12', 3),
      '(renaming ab12-3) IMG_1.HEIC',
    );
    assert.notEqual(tempName('a', 't', 1), tempName('a', 't', 2));
  });

  test('fit the disk, whatever the name', () => {
    for (const name of ['a'.repeat(255), 'é'.repeat(120), '🎉'.repeat(63)]) {
      const temp = tempName(name, 'ab12', 1000);
      assert.ok(utf8Length(temp.normalize('NFD')) <= 255, temp);
      assert.ok(temp.startsWith('(renaming ab12-1000) '));
      // Never half a character.
      assert.equal(Buffer.from(temp).toString(), temp);
    }
  });
});

describe('what a rename and its Undo say', () => {
  test('the card’s title', () => {
    assert.equal(renamedTitle(1), 'Renamed 1 file');
    assert.equal(renamedTitle(12), 'Renamed 12 files');
  });

  test('all back, some back, none', () => {
    const none = { moved: [], taken: [], failed: [] };
    assert.equal(undoWords({ back: 12, ...none }), 'Renamed back 12 files.');
    assert.equal(undoWords({ back: 0, ...none }), 'Nothing to undo.');
    assert.equal(
      undoWords({ back: 2, moved: ['b.txt'], taken: [], failed: [] }),
      'Renamed back 2 of 3 files. Left b.txt: moved or changed since.',
    );
    assert.equal(
      undoWords({ back: 0, moved: [], taken: ['x', 'y'], failed: ['z'] }),
      'Nothing was renamed back. Left x and y: another file has their old name now. Left z: the disk wouldn’t rename it.',
    );
  });

  test('many names: three, then how many more', () => {
    assert.match(
      undoWords({
        back: 0,
        moved: ['a', 'b', 'c', 'd', 'e'],
        taken: [],
        failed: [],
      }),
      /Left a, b, c and 2 more: moved/,
    );
  });
});

describe('what the list says it showed', () => {
  test('each file in the order given, its first stamp, its new name', () => {
    const rows = checkRenames(
      [file(1, 'b.txt'), file(0, 'a.txt')],
      ['b.txt', 'x.txt'],
    );
    assert.deepEqual(
      shownFiles(['0', '1', '2'], rows, new Map([['0', 's0']])),
      [
        { stamp: 's0', name: 'x.txt' },
        { stamp: '', name: null },
        { stamp: '', name: null },
      ],
    );
  });

  test('the button waits until main has said where each file is', () => {
    assert.equal(waitingReason(['a'], new Map()), 'Checking the files…');
    assert.equal(waitingReason(['a'], new Map([['a', null]])), null);
  });

  test('what main takes from the page: only that shape', () => {
    const good = { locale: 'en-GB', files: [{ stamp: 'ab', name: 'x' }] };
    assert.deepEqual(checkListShown(good, 1), good);
    for (const bad of [
      null,
      'x',
      { ...good, files: [] },
      { ...good, locale: 'x'.repeat(65) },
      { ...good, files: [{ stamp: 1, name: 'x' }] },
      { ...good, files: [{ stamp: 'a', name: 'x'.repeat(1025) }] },
      { ...good, files: [{ stamp: 'a', name: 3 }] },
      { ...good, files: [null] },
    ]) {
      assert.equal(checkListShown(bad, 1), null, JSON.stringify(bad));
    }
  });
});
