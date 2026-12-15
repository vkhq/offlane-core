// SPDX-License-Identifier: GPL-3.0-or-later
// One locked file in the Offlane folder: it opens only with the folder's key
// and in its own place, and a file swapped for another, cut short, or
// changed by one byte is refused. Its form can be read without the key.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';

import { LOCKED_FILE_PROBLEMS } from '../../../shared/folder/password';
import { makeFolderKey } from '../../../src/folder/key';
import {
  lockFile,
  MAX_LOCKED_BYTES,
  openLocked,
  peekLocked,
} from '../../../src/folder/lockedFile';
import { sealBackup } from '../../../src/launcher/backupFile';

const KEY = makeFolderKey();
const SNIPPET = { kind: 'snippet', id: '3fa1b2c3d4e5' };
const TEXT = Buffer.from(
  JSON.stringify({ name: 'Home address', text: '1 Long Lane, London' }),
);
const FORM = { format: 3, needs: 2 };

const locked = (content = TEXT, name = SNIPPET, numbers = FORM) =>
  lockFile(content, KEY, name, numbers);

describe('a locked file', () => {
  test('opens with the folder’s key, in its own place', () => {
    assert.deepEqual(openLocked(locked(), KEY, SNIPPET), {
      ok: true,
      content: TEXT,
      ...FORM,
    });
  });

  test('says nothing of what it holds', () => {
    const file = locked();
    for (const part of ['Home address', 'Long Lane', 'snippet', SNIPPET.id]) {
      assert.equal(file.includes(part), false, part);
    }
  });

  test('the same item locked twice gives two different files', () => {
    assert.notDeepEqual(locked(), locked());
  });

  test('holds nothing, or a picture’s bytes, as well as text', () => {
    const picture = randomBytes(100_000);
    const pad = { kind: 'pad-picture', id: 'aa01' };
    assert.deepEqual(openLocked(locked(Buffer.alloc(0)), KEY, SNIPPET), {
      ok: true,
      content: Buffer.alloc(0),
      ...FORM,
    });
    assert.deepEqual(
      openLocked(locked(picture, pad, { format: 1, needs: 1 }), KEY, pad),
      { ok: true, content: picture, format: 1, needs: 1 },
    );
  });

  test('its form is read without the key', () => {
    assert.deepEqual(peekLocked(locked()), { ok: true, sealing: 1, ...FORM });
  });

  test('changed by one byte anywhere, it is refused', () => {
    const file = locked();
    for (let at = 0; at < file.length; at++) {
      for (const change of [1, 0x80]) {
        const changed = Buffer.from(file);
        changed[at] ^= change;
        const opened = openLocked(changed, KEY, SNIPPET);
        assert.equal(opened.ok, false, `byte ${at}`);
      }
    }
  });

  test('cut short anywhere, or made longer, it is refused', () => {
    const file = locked();
    for (let length = 0; length < file.length; length++) {
      const opened = openLocked(file.subarray(0, length), KEY, SNIPPET);
      assert.equal(opened.ok, false, `${length} bytes`);
    }
    const longer = Buffer.concat([file, Buffer.of(0)]);
    assert.deepEqual(openLocked(longer, KEY, SNIPPET), {
      ok: false,
      problem: 'damaged',
    });
  });

  test('cut short in its start, it is damaged, not something else', () => {
    const file = locked();
    for (const length of [16, 20, 24, 30, 40]) {
      assert.deepEqual(openLocked(file.subarray(0, length), KEY, SNIPPET), {
        ok: false,
        problem: 'damaged',
      });
    }
  });

  test('swapped for another item’s file, it is refused', () => {
    const other = { kind: 'snippet', id: '3fa1b2c3d4e6' };
    const theirs = lockFile(Buffer.from('another'), KEY, other, FORM);
    assert.deepEqual(openLocked(theirs, KEY, SNIPPET), {
      ok: false,
      problem: 'damaged',
    });
    // The same id, of another kind.
    const recipe = { kind: 'recipe', id: SNIPPET.id };
    assert.deepEqual(openLocked(locked(), KEY, recipe), {
      ok: false,
      problem: 'damaged',
    });
    // Two names that would run together as the same letters.
    const split = lockFile(TEXT, KEY, { kind: 'ab', id: 'c' }, FORM);
    assert.deepEqual(openLocked(split, KEY, { kind: 'a', id: 'bc' }), {
      ok: false,
      problem: 'damaged',
    });
  });

  test('locked with another folder’s key, it is refused', () => {
    const theirs = lockFile(TEXT, makeFolderKey(), SNIPPET, FORM);
    assert.deepEqual(openLocked(theirs, KEY, SNIPPET), {
      ok: false,
      problem: 'damaged',
    });
  });

  test('a form changed in its start, even to an older one, is refused', () => {
    const file = locked();
    const older = Buffer.from(file);
    older.writeUInt32BE(2, 15);
    assert.deepEqual(peekLocked(older), {
      ok: true,
      sealing: 1,
      format: 2,
      needs: 2,
    });
    assert.deepEqual(openLocked(older, KEY, SNIPPET), {
      ok: false,
      problem: 'damaged',
    });
  });

  test('a file that isn’t locked is said to be so', () => {
    for (const file of [
      Buffer.alloc(0),
      Buffer.from('{"kind":"snippet"}'),
      randomBytes(200),
    ]) {
      assert.deepEqual(openLocked(file, KEY, SNIPPET), {
        ok: false,
        problem: 'not-locked',
      });
    }
  });

  test('a backup file isn’t a locked file', async () => {
    const backup = await sealBackup({ v: 1 }, 'correct horse battery', 10);
    assert.deepEqual(peekLocked(backup), { ok: false, problem: 'not-locked' });
  });

  test('sealed a way a newer Offlane knows, its form can still be read', () => {
    const file = locked();
    file[23] = 2;
    assert.deepEqual(peekLocked(file), { ok: true, sealing: 2, ...FORM });
    assert.deepEqual(openLocked(file, KEY, SNIPPET), {
      ok: false,
      problem: 'newer',
    });
  });

  test('a start that can’t be one of ours is damaged', () => {
    const cases: [number, number, number][] = [
      [0, 1, 1],
      [1, 0, 1],
      [2, 3, 1],
      [1, 1, 0],
    ];
    for (const [format, needs, sealing] of cases) {
      const file = locked();
      file.writeUInt32BE(format, 15);
      file.writeUInt32BE(needs, 19);
      file[23] = sealing;
      assert.deepEqual(
        peekLocked(file),
        { ok: false, problem: 'damaged' },
        `${format} ${needs} ${sealing}`,
      );
    }
  });

  test('a file larger than any locked file is refused unread', () => {
    const file = Buffer.alloc(MAX_LOCKED_BYTES + 1);
    locked().copy(file);
    assert.deepEqual(peekLocked(file), { ok: false, problem: 'damaged' });
    assert.deepEqual(openLocked(file, KEY, SNIPPET), {
      ok: false,
      problem: 'damaged',
    });
  });

  test('a name, key or form that isn’t one is never locked or opened', () => {
    const file = locked();
    for (const name of [
      { kind: '', id: 'a' },
      { kind: 'snippet', id: '' },
      { kind: 'snippet', id: 'x'.repeat(256) },
    ]) {
      assert.throws(() => lockFile(TEXT, KEY, name, FORM), /Not a name/);
      assert.deepEqual(openLocked(file, KEY, name), {
        ok: false,
        problem: 'damaged',
      });
    }
    assert.throws(
      () => lockFile(TEXT, KEY.subarray(1), SNIPPET, FORM),
      /Not a folder key/,
    );
    assert.deepEqual(openLocked(file, KEY.subarray(1), SNIPPET), {
      ok: false,
      problem: 'damaged',
    });
    for (const numbers of [
      { format: 1, needs: 2 },
      { format: 0, needs: 0 },
      { format: 1.5, needs: 1 },
      { format: 2 ** 32, needs: 1 },
    ]) {
      assert.throws(() => lockFile(TEXT, KEY, SNIPPET, numbers), /Not a form/);
    }
  });

  test('more than a locked file may hold is never locked', () => {
    assert.throws(
      () => lockFile(Buffer.alloc(MAX_LOCKED_BYTES), KEY, SNIPPET, FORM),
      /Too much/,
    );
  });

  test('a part of a larger buffer is read as itself', () => {
    const file = locked();
    const around = Buffer.concat([Buffer.from('before'), file, Buffer.of(9)]);
    const inside = around.subarray(6, 6 + file.length);
    assert.deepEqual(openLocked(inside, KEY, SNIPPET), {
      ok: true,
      content: TEXT,
      ...FORM,
    });
  });

  test('what is said holds nothing of the file', () => {
    for (const message of Object.values(LOCKED_FILE_PROBLEMS)) {
      assert.equal(message.includes(SNIPPET.id), false);
    }
  });
});
