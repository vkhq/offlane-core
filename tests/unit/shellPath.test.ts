import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { readShellPath } from '../../main/engine/external';

describe('the PATH of the person’s shell', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'offlane-shell-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const shell = (name: string, script: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  test('read, whatever else it prints', async () => {
    const file = shell('talks', 'echo hello; PATH=/one:/two; eval "$2"');
    assert.deepEqual(await readShellPath(file), ['/one', '/two']);
  });

  test('a shell that hangs and ignores being stopped doesn’t hold it up', async () => {
    const file = shell('hangs', "trap '' TERM; sleep 20 & wait; exec sleep 20");
    const began = Date.now();
    assert.deepEqual(await readShellPath(file, 300), []);
    assert.ok(Date.now() - began < 5000);
  });
});
