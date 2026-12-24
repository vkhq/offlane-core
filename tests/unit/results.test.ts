import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkResult,
  leftNote,
  resultFiles,
  trashQuestion,
} from '../../shared/results';

const id = '6b1f0a52-9a3c-4c55-9d1e-0d8f6b2c7a11';

describe('results', () => {
  test('a page names one by its job’s id, and which file it made', () => {
    assert.deepEqual(checkResult({ source: 'tool', id }), {
      source: 'tool',
      id,
    });
    assert.deepEqual(
      checkResult({ source: 'download', id, index: 2, path: '/etc/hosts' }),
      { source: 'download', id, index: 2 },
    );
    for (const bad of [
      null,
      'x',
      { source: 'file', id },
      { source: 'tool', id: '/etc/hosts' },
      { source: 'tool', id, index: -1 },
      { source: 'tool', id, index: 1.5 },
      { source: 'tool', id, index: '0' },
    ]) {
      assert.throws(() => checkResult(bad), /Not a result/);
    }
  });

  test('all its files, or the one named; none past the last', () => {
    assert.deepEqual(resultFiles(['/a', '/b']), ['/a', '/b']);
    assert.deepEqual(resultFiles(['/a', '/b'], 1), ['/b']);
    assert.deepEqual(resultFiles(['/a', '/b'], 2), []);
  });

  test('what is asked before the Trash', () => {
    assert.equal(trashQuestion(['a.mov']), 'Move “a.mov” to the Trash?');
    assert.equal(trashQuestion(['a', 'b']), 'Move 2 files to the Trash?');
  });

  test('what is said of files left out of the Trash', () => {
    const said = (moved: number, changed: number, unknown = 0) =>
      leftNote({ moved, changed, unknown });
    assert.equal(said(0, 0), null);
    assert.equal(said(3, 0), null);
    assert.equal(
      said(0, 1),
      'This file has changed since Offlane saved it, so it was left where it is.',
    );
    assert.equal(
      said(0, 0, 1),
      'Offlane can’t tell whether this is the file it saved, so it was left where it is. You can move it to the Trash in Finder.',
    );
    assert.equal(
      said(1, 2),
      '1 moved to the Trash. 2 changed since, so left as they are.',
    );
    assert.equal(
      said(1200, 1),
      '1,200 moved to the Trash. 1 changed since, so left as it is.',
    );
    assert.equal(said(0, 2), '2 changed since, so left as they are.');
    assert.equal(
      said(1, 1, 2),
      '1 moved to the Trash. 1 changed since, so left as it is. 2 can’t be told from your own files, so left as they are. You can move them to the Trash in Finder.',
    );
  });
});
