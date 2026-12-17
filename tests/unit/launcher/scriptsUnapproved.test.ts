// SPDX-License-Identifier: GPL-3.0-or-later
// Which scripts aren't approved on this Mac, as the list of what it still
// needs asks: new ones, changed ones, and those that lost their executable
// mark in copying. Real scripts in a temporary folder; nothing is run,
// approved or marked by asking.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { ScriptCommands } from '../../../src/launcher/features/scripts';
import { Views } from '../../../src/launcher/views';

// As it really is: macOS's temporary folder is reached through a link.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'unapproved-')));
const made: ScriptCommands[] = [];
after(() => {
  for (const scripts of made) scripts.stop();
  rmSync(root, { recursive: true, force: true });
});

const script = (title: string) =>
  `#!/bin/sh\n# @offlane.title ${title}\n# @offlane.mode compact\necho ${title}\n`;

const hashOf = (file: string) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

describe('scripts not approved on this Mac', () => {
  test('new, changed and unmarked ones, and nothing changed by asking', async () => {
    const top = path.join(root, 'Offlane');
    const folder = path.join(top, 'support', 'scripts');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const approvals = new Map<string, string>();
    const calls: string[] = [];
    const scripts = new ScriptCommands({
      folder: () => folder,
      home: () => root,
      offlaneFolder: () => top,
      approved: (file) => approvals.get(file),
      approve: (file) => calls.push(`approve ${path.basename(file)}`),
      views: new Views(() => {}),
      learnt: () => ({ frecency: {}, affinity: {}, aliases: {} }),
      recordUse: () => calls.push('learn'),
      hidePanel: async () => void calls.push('hide'),
      visible: () => false,
      tell: () => calls.push('tell'),
    });
    made.push(scripts);
    const write = (name: string, title: string, mode = 0o700) => {
      const file = path.join(folder, name);
      writeFileSync(file, script(title));
      chmodSync(file, mode);
      return file;
    };
    const approved = write('approved.sh', 'Approved');
    approvals.set(approved, hashOf(approved));
    write('new.sh', 'Brand New');
    const changed = write('changed.sh', 'Changed');
    approvals.set(changed, 'f'.repeat(64));
    // Copied over without its mark: listed in the Offlane folder's scripts
    // folder all the same, and gets it back only once approved.
    const unmarked = write('unmarked.sh', 'Unmarked', 0o600);
    approvals.set(unmarked, hashOf(unmarked));
    await scripts.sync();

    const found = await scripts.unapproved(100);
    assert.deepEqual(found.map(({ title }) => title).sort(), [
      'Brand New',
      'Changed',
      'Unmarked',
    ]);
    for (const { itemId } of found) assert.match(itemId, /^script:/);
    assert.equal((await scripts.unapproved(1)).length, 1);
    // Asking approved, ran and marked nothing.
    assert.deepEqual(calls, []);
    assert.equal(statSync(unmarked).mode & 0o777, 0o600);
  });
});
