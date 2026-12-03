import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkResult, resultFiles, trashQuestion } from '../../shared/results';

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
});
