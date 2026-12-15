// SPDX-License-Identifier: GPL-3.0-or-later
// The parts of the Offlane folder that are one file each: read as
// untrusted, brought up to date, and written again changing only what
// changed.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { chainProblem } from '../../../shared/folder/forms';
import { SUPPORT_FILES } from '../../../shared/folder/layout';
import {
  FILE_CHAINS,
  isOneFile,
  ONE_FILES,
  type OneFile,
  oneFilePath,
  oneFileToWrite,
  readOneFile,
  sealedName,
} from '../../../shared/folder/oneFiles';

const file = (more: Record<string, unknown> = {}) => ({
  file: 'settings',
  format: 1,
  needs: 1,
  changed: 5,
  value: { theme: 'dark' },
  ...more,
});

describe('the parts that are one file', () => {
  test('each has its place at the top of support, locked where it should be', () => {
    assert.equal(oneFilePath('settings'), `support/${SUPPORT_FILES.settings}`);
    assert.equal(oneFilePath('shortcuts'), 'support/shortcuts.json');
    assert.equal(oneFilePath('thisMac'), 'support/this-mac.json');
    assert.equal(oneFilePath('learnt'), 'support/learnt.locked');
    assert.equal(ONE_FILES.learnt.locked, true);
    for (const part of ['settings', 'shortcuts', 'thisMac'] as const) {
      assert.equal(ONE_FILES[part].locked, false, part);
    }
    assert.deepEqual(sealedName('learnt'), { kind: 'file', id: 'learnt' });
    assert.equal(isOneFile('settings'), true);
    assert.equal(isOneFile('quicklink'), false);
    assert.equal(isOneFile('toString'), false);
  });

  test('every chain is whole', () => {
    for (const part of Object.keys(ONE_FILES) as OneFile[]) {
      assert.equal(FILE_CHAINS[part].file, part);
      assert.equal(chainProblem(FILE_CHAINS[part]), null, part);
    }
  });

  test('a sound file is read, with keys it doesn’t know kept', () => {
    const read = readOneFile(file({ later: true }), 'settings');
    assert.equal(read.status, 'ok');
    if (read.status !== 'ok') return;
    assert.deepEqual(read.read.value, { theme: 'dark' });
    assert.equal(read.read.changed, 5);
    assert.deepEqual(read.read.extra, { later: true });
  });

  test('one that isn’t sound, or is another part’s, is refused', () => {
    for (const bad of [
      null,
      [],
      file({ file: 'shortcuts' }),
      file({ format: 0 }),
      file({ needs: 2, format: 1 }),
      file({ changed: -1 }),
      file({ changed: '5' }),
      file({ value: [] }),
      file({ value: 'dark' }),
    ]) {
      assert.deepEqual(readOneFile(bad, 'settings'), { status: 'bad' });
    }
  });

  test('one that needs a newer Offlane is said so', () => {
    assert.deepEqual(readOneFile(file({ format: 3, needs: 2 }), 'settings'), {
      status: 'newer',
      needs: 2,
    });
  });

  test('written again, only what changed changes', () => {
    const raw = file({
      format: 2,
      later: 'kept',
      value: { theme: 'dark', laterSetting: 7 },
    });
    const read = readOneFile(raw, 'settings');
    assert.equal(read.status, 'ok');
    if (read.status !== 'ok') return;
    const written = oneFileToWrite(
      { read: read.read, understood: { theme: 'dark' } },
      { file: 'settings', value: { theme: 'light' }, changed: 9 },
    );
    assert.deepEqual(written, {
      file: 'settings',
      format: 2,
      needs: 1,
      changed: 9,
      value: { theme: 'light', laterSetting: 7 },
      later: 'kept',
    });
    assert.deepEqual(
      oneFileToWrite(null, {
        file: 'learnt',
        value: { ranks: {} },
        changed: 1,
      }),
      { file: 'learnt', format: 1, needs: 1, changed: 1, value: { ranks: {} } },
    );
  });
});
