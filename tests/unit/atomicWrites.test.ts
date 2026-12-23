// SPDX-License-Identifier: GPL-3.0-or-later
// Offlane's own data written whole, on a real temporary folder: whatever
// was there before, the file is readable by the person alone.
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { writeJsonAtomic, writeTextAtomic } from '../../src/files';

let dir = '';
let file = '';
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'offlane-atomic-')));
  file = path.join(dir, 'kept.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Writes a file every account on the Mac can read, whatever the umask. */
const writeOpen = (at: string) => {
  writeFileSync(at, 'before');
  chmodSync(at, 0o644);
};

for (const [name, write] of [
  ['writeJsonAtomic', async () => writeJsonAtomic(file, 'now')],
  ['writeTextAtomic', () => writeTextAtomic(file, '"now"')],
] as const) {
  describe(name, () => {
    const isPrivate = () => {
      assert.equal(readFileSync(file, 'utf8'), '"now"');
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(dir), ['kept.json']);
    };

    test('makes a new file private', async () => {
      await write();
      isPrivate();
    });

    test('makes a file others could read private as it replaces it', async () => {
      writeOpen(file);
      await write();
      isPrivate();
    });
  });
}

test('a temp file a crash left doesn’t lend its mode', () => {
  writeOpen(`${file}.tmp`);
  writeJsonAtomic(file, 'now');
  assert.equal(statSync(file).mode & 0o777, 0o600);
});
