// SPDX-License-Identifier: GPL-3.0-or-later
// Watching a real folder: a change in it is heard with the name of what
// changed, which folder rules go by to notice a file that went away.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { watchFolder } from '../../../src/launcher/screenshots/watch';

test('a file deleted is heard by its name', async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'watch-')));
  const file = path.join(dir, 'clip.mov');
  const heard = new Set<string | undefined>();
  const stop = watchFolder(dir, (name) => heard.add(name));
  try {
    // The system may take a moment to start telling, so it is done again
    // until it is heard.
    for (let tries = 0; tries < 200 && !heard.has('clip.mov'); tries += 1) {
      writeFileSync(file, 'video');
      rmSync(file);
      await wait(50);
    }
    assert.ok(heard.has('clip.mov'));
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
